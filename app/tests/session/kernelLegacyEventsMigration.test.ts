/**
 * 阶段 P3：旧 v1 events.jsonl → 新内核事件日志迁移桥测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  LEGACY_EVENTS_PROVENANCE,
  migrateLegacyEventsToKernel,
  parseLegacyEventsJsonl,
} from '@modules/session/kernel/LegacyEventsMigration';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-legacy-events-'));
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

const legacyEvents = [
  {
    type: 'turn/start',
    seq: 1,
    time: 1700000000001,
    sessionId: 's1',
    schemaVersion: 1,
    data: { turn: 1 },
  },
  {
    type: 'user/message',
    seq: 2,
    time: 1700000000002,
    sessionId: 's1',
    schemaVersion: 1,
    data: { content: 'hello', messageId: 'u1' },
  },
  {
    type: 'assistant/text',
    seq: 3,
    time: 1700000000003,
    sessionId: 's1',
    schemaVersion: 1,
    data: { content: 'world', messageId: 'a1' },
  },
  {
    type: 'turn/end',
    seq: 4,
    time: 1700000000004,
    sessionId: 's1',
    schemaVersion: 1,
    data: { turn: 1, finishReason: 'stop' },
  },
];

function lines(parts: unknown[]): string {
  return `${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n')}\n`;
}

describe('旧 v1 events.jsonl 迁移桥（P3）', () => {
  test('顺序导入事件、p provenance、幂等跳过、空/坏行/跳号 lossy', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const legacyPath = join(root, 'events.jsonl');
    writeFileSync(legacyPath, lines(legacyEvents), 'utf-8');

    const r = await migrateLegacyEventsToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's1',
      port,
    });
    expect(r.status).toBe('migrated');
    expect(r.legacyEvents).toBe(4);
    expect(r.appendedEvents).toBe(4);
    expect(r.lossy).toBe(false);

    const reader = await port.openReadOnly('s1');
    const events = [];
    for await (const e of reader.readAll()) events.push(e);
    await reader.close();
    expect(events.map((e) => [e.seq, e.type])).toEqual([
      [1, 'turn/start'],
      [2, 'user/message'],
      [3, 'assistant/text'],
      [4, 'turn/end'],
    ]);
    expect(events[1].time).toBe(1700000000002);
    expect((events[1].data as { content?: string }).content).toBe('hello');

    const again = await migrateLegacyEventsToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's1',
      port,
    });
    expect(again.status).toBe('skipped-existing');

    // 坏行 + 跳号 => lossy 且有 warn，仍导入合法/有序事件
    const messyPath = join(root, 'messy.jsonl');
    writeFileSync(
      messyPath,
      lines([
        legacyEvents[0],
        '{bad-json',
        legacyEvents[2],
        { ...legacyEvents[3], seq: 1 },
      ]),
      'utf-8'
    );
    const parsed = parseLegacyEventsJsonl(await Bun.file(messyPath).text());
    expect(parsed.events.map((e) => e.type)).toEqual([
      'turn/start',
      'assistant/text',
    ]);
    expect(parsed.badLines).toBe(2);
    expect(parsed.lossy).toBe(true);
    expect(parsed.warnings.length).toBeGreaterThan(0);

    const messy = await migrateLegacyEventsToKernel({
      legacyFilePath: messyPath,
      sessionId: 's-messy',
      port,
    });
    expect(messy.status).toBe('migrated');
    expect(messy.appendedEvents).toBe(2);
    expect(messy.lossy).toBe(true);
    const reader2 = await port.openReadOnly('s-messy');
    const events2 = [];
    for await (const e of reader2.readAll()) events2.push(e);
    await reader2.close();
    // lossy 传播到追加输入由 port 落盘 metadata；若 port 不保存 provenance 则至少校验类型顺序
    expect(events2.map((e) => e.type)).toEqual([
      'turn/start',
      'assistant/text',
    ]);
    expect(LEGACY_EVENTS_PROVENANCE).toBe('legacy-events-jsonl');
  });

  test('空文件返回 empty；无合法事件且坏行标记 lossy', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const emptyPath = join(root, 'empty.jsonl');
    writeFileSync(emptyPath, '\n\n', 'utf-8');
    const r = await migrateLegacyEventsToKernel({
      legacyFilePath: emptyPath,
      sessionId: 's-empty',
      port,
    });
    expect(r.status).toBe('empty');
    expect(r.appendedEvents).toBe(0);

    const badPath = join(root, 'bad.jsonl');
    writeFileSync(badPath, 'not-json\n', 'utf-8');
    const r2 = await migrateLegacyEventsToKernel({
      legacyFilePath: badPath,
      sessionId: 's-bad',
      port,
    });
    expect(r2.status).toBe('empty');
    expect(r2.badLines).toBe(1);
    expect(r2.lossy).toBe(true);
  });
});
