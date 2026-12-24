/**
 * 阶段 P3：新内核事件日志反向导出旧投影测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { migrateLegacyMessagesToKernel } from '@modules/session/kernel/LegacyMessagesMigration';
import {
  exportKernelEventsToLegacyMessages,
  exportKernelSessionToLegacyFile,
  serializeLegacyMessagesJsonl,
} from '@modules/session/kernel/KernelLegacyExport';
import { compareLegacyMessagesWithKernelEvents } from '@modules/session/kernel/SessionShadowCompare';
import { parseLegacyMessagesJsonl } from '@modules/session/kernel/LegacyMessagesMigration';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-legacy-export-'));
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

const legacyLines = [
  JSON.stringify({
    id: 'u1',
    role: 'user',
    content: 'question',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'answer',
    timestamp: 1700000000002,
  }),
];

describe('新内核反向导出旧投影（P3）', () => {
  test('事件派生导出保持 id/role/content，log-only 不导出', () => {
    const events: LiriEvent[] = [
      {
        type: 'turn/start',
        seq: 1,
        time: 1,
        sessionId: 's-exp',
        data: { turn: 1 },
      } as LiriEvent,
      {
        type: 'user/message',
        seq: 2,
        time: 2,
        sessionId: 's-exp',
        data: { content: 'hi', messageId: 'u1' },
      } as LiriEvent,
      {
        type: 'assistant/text',
        seq: 3,
        time: 3,
        sessionId: 's-exp',
        data: { content: 'yo', messageId: 'a1' },
      } as LiriEvent,
      {
        type: 'context/steering',
        seq: 4,
        time: 4,
        sessionId: 's-exp',
        data: { text: 'steer', source: 'user' },
      } as LiriEvent,
      {
        type: 'turn/end',
        seq: 5,
        time: 5,
        sessionId: 's-exp',
        data: { turn: 1, finishReason: 'stop' },
      } as LiriEvent,
    ];
    const messages = exportKernelEventsToLegacyMessages(events);
    expect(messages.map((m) => [m.id, m.role, m.content])).toEqual([
      ['u1', 'user', 'hi'],
      ['a1', 'assistant', 'yo'],
    ]);
    expect(messages.every((m) => m.sessionId === 's-exp')).toBe(true);
    const jsonl = serializeLegacyMessagesJsonl(messages);
    expect(jsonl.endsWith('\n')).toBe(true);
    expect(jsonl.split('\n').filter(Boolean).length).toBe(2);
  });

  test('迁移 → 反向导出 → 再解析，与内核事件影子对比一致', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(legacyPath, `${legacyLines.join('\n')}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-roundtrip',
      port,
    });

    const outPath = join(root, 'exported.jsonl');
    const exp = await exportKernelSessionToLegacyFile(
      port,
      's-roundtrip',
      outPath
    );
    expect(exp.messages).toBe(2);
    const parsedExport = parseLegacyMessagesJsonl(
      await Bun.file(outPath).text()
    );
    expect(parsedExport.badLines).toBe(0);
    expect(parsedExport.messages.map((m) => [m.id, m.role, m.content])).toEqual(
      [
        ['u1', 'user', 'question'],
        ['a1', 'assistant', 'answer'],
      ]
    );

    const reader = await port.openReadOnly('s-roundtrip');
    const events: LiriEvent[] = [];
    for await (const e of reader.readAll()) events.push(e);
    const report = compareLegacyMessagesWithKernelEvents(
      parsedExport.messages as never,
      events
    );
    expect(report.ok).toBe(true);
  });
});
