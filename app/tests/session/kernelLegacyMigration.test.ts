/**
 * 阶段 P2：旧 messages.jsonl → 新内核事件日志迁移桥测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  migrateLegacyMessagesToKernel,
  parseLegacyMessagesJsonl,
} from '@modules/session/kernel/LegacyMessagesMigration';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-legacy-migration-'));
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
    content: 'legacy question',
    timestamp: 1700000000001,
  }),
  JSON.stringify({
    id: 'a1',
    role: 'assistant',
    content: 'legacy answer',
    timestamp: 1700000000002,
  }),
  JSON.stringify({
    id: 't1',
    role: 'assistant',
    content: '',
    timestamp: 1700000000003,
    tool_calls: [
      {
        id: 'call-1',
        type: 'function',
        function: { name: 'bash', arguments: '{"command":"echo ok"}' },
      },
    ],
  }),
  JSON.stringify({
    id: 'r1',
    role: 'tool',
    toolCallId: 'call-1',
    content: 'ok',
    timestamp: 1700000000004,
    metadata: { parentMessageId: 't1' },
  }),
];

describe('旧消息迁移桥（P2）', () => {
  test('解析坏行计数', () => {
    const parsed = parseLegacyMessagesJsonl(
      `${legacyLines[0]}\n{bad json\n\n${legacyLines[1]}\n`
    );
    expect(parsed.messages.length).toBe(2);
    expect(parsed.badLines).toBe(1);
  });

  test('干净迁移：事件带 provenance、消息面派生与旧消息等价、重复调用跳过', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(legacyPath, `${legacyLines.join('\n')}\n`, 'utf-8');
    const port = new JsonlSessionPersistence(join(root, 'kernel'));

    const r = await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-clean',
      port,
    });
    expect(r.status).toBe('migrated');
    expect(r.migratedMessages).toBe(4);
    expect(r.badLines).toBe(0);
    expect(r.lossy).toBe(false);
    expect(r.generatedEvents).toBeGreaterThan(0);
    expect(r.appendedEvents).toBe(r.generatedEvents);

    const reader = await port.openReadOnly('s-clean');
    const events: LiriEvent[] = [];
    for await (const e of reader.readAll()) events.push(e);
    expect(events.length).toBe(r.generatedEvents);
    for (const event of events) {
      const raw = event as unknown as Record<string, unknown>;
      expect(raw.provenance).toBe('legacy-messages-jsonl');
      expect(raw.lossy).toBeUndefined();
    }
    // v0 顶层 timestamp 必须保留为事件时间（不得全部退化为固定基准值）
    const eventTimes = events.map((e) => e.time);
    expect(eventTimes).toContain(1700000000001);
    expect(eventTimes).toContain(1700000000002);
    expect(eventTimes).toContain(1700000000003);
    expect(eventTimes).toContain(1700000000004);

    const surface = deriveSessionSurface(events);
    const roles = surface.messages.map((m) => m.role);
    expect(roles).toContain('user');
    expect(roles).toContain('assistant');
    const userMsgs = surface.messages.filter((m) => m.role === 'user');
    expect(userMsgs.map((m) => m.content)).toEqual(['legacy question']);

    const r2 = await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-clean',
      port,
    });
    expect(r2.status).toBe('skipped-existing');
    expect(r2.appendedEvents).toBe(0);
    const reader2 = await port.openReadOnly('s-clean');
    let count2 = 0;
    for await (const _e of reader2.readAll()) count2++;
    expect(count2).toBe(events.length);
  });

  test('坏行/转换告警 ⇒ lossy=true 并落到事件 provenance/lossy', async () => {
    const root = newRoot();
    const legacyPath = join(root, 'messages.jsonl');
    writeFileSync(
      legacyPath,
      `${legacyLines[0]}\n{bad json\n${legacyLines[1]}\n`,
      'utf-8'
    );
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const r = await migrateLegacyMessagesToKernel({
      legacyFilePath: legacyPath,
      sessionId: 's-lossy',
      port,
    });
    expect(r.status).toBe('migrated');
    expect(r.badLines).toBe(1);
    expect(r.lossy).toBe(true);
    expect(r.warnings.length).toBeGreaterThan(0);
    const reader = await port.openReadOnly('s-lossy');
    const events: LiriEvent[] = [];
    for await (const e of reader.readAll()) events.push(e);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const raw = event as unknown as Record<string, unknown>;
      expect(raw.lossy).toBe(true);
    }
  });
});
