/**
 * 格式 v2 迁移与失败回滚演练（2026-12-25）：
 * - 旧代 golden 语料只读内存迁移，不改旧文件/format；
 * - 写打开发布不可变 v2 文件并原子切 format；
 * - 迁移失败/发布失败（format 写失败）回滚新文件，旧代保持可读，重试成功。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fsPromises from 'fs/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { defineSessionFormatMigration } from '@modules/session/kernel/SessionFormatChain';
import {
  SESSION_FORMAT_V1_TO_V2,
  SESSION_FORMAT_V2_GENERATION,
  SESSION_FORMAT_V2_MIGRATIONS,
} from '@modules/session/kernel/SessionFormatV2Migration';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
const fixturePath = fileURLToPath(
  new URL('./fixtures/session-format/v1-golden.jsonl', import.meta.url)
);

function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-format-v2-drill-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function seedGoldenV1(root: string): string {
  const sessionDir = join(root, 's_s-golden');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, 'format.json'),
    JSON.stringify({ generation: 1 }),
    'utf8'
  );
  writeFileSync(
    join(sessionDir, 'events.jsonl'),
    readFileSync(fixturePath, 'utf8'),
    'utf8'
  );
  return sessionDir;
}

async function readAll(
  port: JsonlSessionPersistence,
  sessionId: string
): Promise<LiriEvent[]> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) events.push(event);
  } finally {
    await reader.close();
  }
  return events;
}

describe('格式 v2 迁移与回滚演练', () => {
  test('golden v1 只读迁移无损：显式 schemaVersion、扩展字段保留、旧文件不变', async () => {
    const root = newRoot();
    const sessionDir = seedGoldenV1(root);
    const beforeEvents = readFileSync(join(sessionDir, 'events.jsonl'), 'utf8');
    const beforeFormat = readFileSync(join(sessionDir, 'format.json'), 'utf8');
    const sourceEvents = beforeEvents
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LiriEvent);

    const port = new JsonlSessionPersistence(root, {
      currentGeneration: SESSION_FORMAT_V2_GENERATION,
      migrations: SESSION_FORMAT_V2_MIGRATIONS,
    });
    const events = await readAll(port, 's-golden');
    expect(events).toHaveLength(sourceEvents.length);
    for (let i = 0; i < events.length; i += 1) {
      expect(events[i].seq).toBe(sourceEvents[i].seq);
      expect(events[i].sessionId).toBe(sourceEvents[i].sessionId);
      expect(events[i].type).toBe(sourceEvents[i].type);
      expect(events[i].schemaVersion).toBe(1);
      expect(events[i].data).toEqual(sourceEvents[i].data);
    }
    expect(
      (events[5].data as { legacyExt?: { keep?: boolean } }).legacyExt
    ).toEqual({ keep: true });
    expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).toBe(
      beforeEvents
    );
    expect(readFileSync(join(sessionDir, 'format.json'), 'utf8')).toBe(
      beforeFormat
    );
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
  });

  test('写打开发布不可变 v2 文件并切 format，旧代文件保持不可变', async () => {
    const root = newRoot();
    const sessionDir = seedGoldenV1(root);
    const beforeEvents = readFileSync(join(sessionDir, 'events.jsonl'), 'utf8');

    const port = new JsonlSessionPersistence(root, {
      currentGeneration: SESSION_FORMAT_V2_GENERATION,
      migrations: SESSION_FORMAT_V2_MIGRATIONS,
    });
    const writer = await port.openForWrite('s-golden');
    const appended = await writer.append({
      type: 'user/message',
      time: 1700000000100,
      data: { content: 'after v2', messageId: 'u-2' },
    });
    expect(appended).toEqual({ ok: true, seq: 9 });
    await writer.close();

    expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).toBe(
      beforeEvents
    );
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 2 });
    const v2Lines = readFileSync(join(sessionDir, 'events.v2.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LiriEvent);
    expect(v2Lines.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(v2Lines.every((e) => e.schemaVersion === 1)).toBe(true);

    const v1Port = new JsonlSessionPersistence(root, { currentGeneration: 1 });
    await expect(v1Port.openReadOnly('s-golden')).rejects.toBeDefined();
  });

  test('迁移失败不发布新代；重试成功', async () => {
    const root = newRoot();
    const sessionDir = seedGoldenV1(root);
    const beforeEvents = readFileSync(join(sessionDir, 'events.jsonl'), 'utf8');
    const failingMigration = defineSessionFormatMigration({
      name: 'v1-to-v2-fail-on-seq-2',
      fromGeneration: 1,
      toGeneration: 2,
      migrateEvent: (event) => {
        if (event.seq === 2) throw new Error('injected migration failure');
        return { ...event, schemaVersion: 1 } as LiriEvent;
      },
    });
    const failingPort = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: [failingMigration],
    });
    await expect(failingPort.openForWrite('s-golden')).rejects.toThrow(
      'injected migration failure'
    );
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 1 });
    expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).toBe(
      beforeEvents
    );
    expect(
      readdirSync(sessionDir).some((name) => name.includes('.migrate.'))
    ).toBe(false);

    const goodPort = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: SESSION_FORMAT_V2_MIGRATIONS,
    });
    const events = await readAll(goodPort, 's-golden');
    expect(events).toHaveLength(8);
    expect(SESSION_FORMAT_V1_TO_V2.name).toBe('v1-to-v2-envelope-normalize');
  });

  test('format.json 切换失败时回收刚发布的新代文件；旧代仍可读，重试可恢复', async () => {
    const root = newRoot();
    const sessionDir = seedGoldenV1(root);
    const beforeEvents = readFileSync(join(sessionDir, 'events.jsonl'), 'utf8');
    let failOnce = true;
    const failingFs = new Proxy(fsPromises, {
      get(target, prop) {
        if (prop === 'rename') {
          return async (...args: Parameters<typeof fsPromises.rename>) => {
            const targetPath = String(args[1]);
            if (targetPath.endsWith('format.json') && failOnce) {
              failOnce = false;
              throw new Error('injected format.json write failure');
            }
            return target.rename(...args);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as typeof fsPromises;
    const failingPort = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: SESSION_FORMAT_V2_MIGRATIONS,
      fs: failingFs,
    });
    await expect(failingPort.openForWrite('s-golden')).rejects.toThrow(
      'injected format.json write failure'
    );
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 1 });
    expect(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8')).toBe(
      beforeEvents
    );

    const retryPort = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: SESSION_FORMAT_V2_MIGRATIONS,
    });
    const writer = await retryPort.openForWrite('s-golden');
    await writer.append({
      type: 'user/message',
      time: 1700000000200,
      data: { content: 'retry', messageId: 'u-3' },
    });
    await writer.close();
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf8'))
    ).toEqual({ generation: 2 });
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(true);
  });
});
