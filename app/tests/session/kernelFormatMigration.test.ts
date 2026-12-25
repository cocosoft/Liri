/**
 * 会话内核格式代际迁移链测试（对齐 DSH session-format 语义）：
 * - 只读打开旧代只在内存迁移，不改旧文件；
 * - 写打开旧代发布新代文件并最后原子切换 format.json，旧代文件保持不可变；
 * - 未来代/缺失迁移/非相邻迁移 fail-closed。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  compileSessionFormatChain,
  defineSessionFormatMigration,
} from '@modules/session/kernel/SessionFormatChain';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-format-migration-'));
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

const v1ToV2 = defineSessionFormatMigration({
  name: 'test-v1-to-v2',
  fromGeneration: 1,
  toGeneration: 2,
  migrateEvent(event: LiriEvent): LiriEvent {
    if (event.type !== 'assistant/text') return event;
    const data = event.data as { content?: string };
    return {
      ...event,
      data: { ...data, content: `${data.content ?? ''} [v2]` },
    } as LiriEvent;
  },
});

async function seedV1(root: string): Promise<void> {
  const port = new JsonlSessionPersistence(root, { currentGeneration: 1 });
  const writer = await port.openForWrite('s-mig');
  await writer.append({
    type: 'turn/start',
    time: 1,
    data: { turn: 1 },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'user/message',
    time: 2,
    data: { content: 'hello', messageId: 'u1' },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'assistant/text',
    time: 3,
    data: { content: 'answer', messageId: 'a1' },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'turn/end',
    time: 4,
    data: { turn: 1, finishReason: 'stop' },
    schemaVersion: 1,
  });
  await writer.close();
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

describe('会话内核格式代际迁移链（W4）', () => {
  test('只读打开旧代在内存迁移且不改旧文件；list 返回当前代逻辑视图', async () => {
    const root = newRoot();
    await seedV1(root);
    const sessionDir = join(root, 's_s-mig');
    const v1EventsPath = join(sessionDir, 'events.jsonl');
    const formatPath = join(sessionDir, 'format.json');
    const beforeEvents = readFileSync(v1EventsPath, 'utf-8');
    const beforeFormat = readFileSync(formatPath, 'utf-8');

    const port2 = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const events = await readAll(port2, 's-mig');
    expect(events.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'assistant/text',
      'turn/end',
    ]);
    expect((events[2].data as { content?: string }).content).toBe(
      'answer [v2]'
    );
    expect(readFileSync(v1EventsPath, 'utf-8')).toBe(beforeEvents);
    expect(readFileSync(formatPath, 'utf-8')).toBe(beforeFormat);
    expect(existsSync(join(sessionDir, 'events.v2.jsonl'))).toBe(false);
    expect(await port2.list()).toEqual([
      { sessionId: 's-mig', generation: 2, lastSeq: 4 },
    ]);
  });

  test('写打开旧代发布新代事件文件并原子切换 format.json，旧代文件保持不可变', async () => {
    const root = newRoot();
    await seedV1(root);
    const sessionDir = join(root, 's_s-mig');
    const v1EventsPath = join(sessionDir, 'events.jsonl');
    const beforeEvents = readFileSync(v1EventsPath, 'utf-8');

    const port2 = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const writer = await port2.openForWrite('s-mig');
    const appended = await writer.append({
      type: 'user/message',
      time: 5,
      data: { content: 'after migrate', messageId: 'u2' },
      schemaVersion: 1,
    });
    expect(appended).toEqual({ ok: true, seq: 5 });
    await writer.close();

    expect(readFileSync(v1EventsPath, 'utf-8')).toBe(beforeEvents);
    expect(
      JSON.parse(readFileSync(join(sessionDir, 'format.json'), 'utf-8'))
    ).toEqual({ generation: 2 });
    const v2EventsPath = join(sessionDir, 'events.v2.jsonl');
    expect(existsSync(v2EventsPath)).toBe(true);
    const v2Lines = readFileSync(v2EventsPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LiriEvent);
    expect(v2Lines.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect((v2Lines[2].data as { content?: string }).content).toBe(
      'answer [v2]'
    );

    const events = await readAll(port2, 's-mig');
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    // 旧代读取器拒绝未来代
    const port1 = new JsonlSessionPersistence(root, { currentGeneration: 1 });
    await expect(port1.openReadOnly('s-mig')).rejects.toBeInstanceOf(
      SessionFormatUnsupportedError
    );
  });

  test('缺失迁移/非相邻/重复/未来代 fail-closed', async () => {
    const root = newRoot();
    await seedV1(root);
    expect(
      () =>
        new JsonlSessionPersistence(root, {
          currentGeneration: 2,
          migrations: [],
        })
    ).toThrow(SessionFormatUnsupportedError);

    expect(() =>
      compileSessionFormatChain(2, [
        defineSessionFormatMigration({
          name: 'skip',
          fromGeneration: 1,
          toGeneration: 3,
          migrateEvent: (event) => event,
        }),
      ])
    ).toThrow(SessionFormatUnsupportedError);

    expect(() => compileSessionFormatChain(3, [v1ToV2])).toThrow(
      SessionFormatUnsupportedError
    );

    expect(() =>
      compileSessionFormatChain(2, [
        v1ToV2,
        defineSessionFormatMigration({
          ...v1ToV2,
          name: 'duplicate-version',
        }),
      ])
    ).toThrow(SessionFormatUnsupportedError);

    const portFuture = new JsonlSessionPersistence(root, {
      currentGeneration: 2,
      migrations: [v1ToV2],
    });
    const writer = await portFuture.openForWrite('s-mig');
    await writer.close();
    // 模拟未来代文件：当前代 2 读取 generation 999 必须拒绝
    const futureRoot = newRoot();
    const p1 = new JsonlSessionPersistence(futureRoot, {
      currentGeneration: 1,
    });
    const w1 = await p1.openForWrite('s-future');
    await w1.close();
    const formatPath = join(futureRoot, 's_s-future', 'format.json');
    const raw = JSON.parse(readFileSync(formatPath, 'utf-8')) as {
      generation: number;
    };
    raw.generation = 999;
    const fs = await import('fs');
    fs.writeFileSync(formatPath, JSON.stringify(raw), 'utf-8');
    await expect(
      new JsonlSessionPersistence(futureRoot, {
        currentGeneration: 2,
        migrations: [v1ToV2],
      }).openReadOnly('s-future')
    ).rejects.toBeInstanceOf(SessionFormatUnsupportedError);
  });
});
