/**
 * 阶段 P2/P3：影子对比工具测试（旧投影消息 vs 新内核事件派生）。
 */
import { describe, expect, test } from 'bun:test';
import { compareLegacyMessagesWithKernelEvents } from '@modules/session/kernel/SessionShadowCompare';
import type { LiriEvent } from '@modules/session/types/events';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-shadow'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

function legacyMsg(id: string, role: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId: 's-shadow',
    role,
    content,
    timestamp: 1700000000000,
  } as UnifiedMessage;
}

describe('影子运行对比（P2/P3）', () => {
  const events: LiriEvent[] = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', { content: 'hello', messageId: 'u1' }),
    ev(3, 'assistant/text', { content: 'world', messageId: 'a1' }),
    ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ];

  test('旧投影与事件派生一致 ⇒ ok=true 且无 issue', () => {
    const report = compareLegacyMessagesWithKernelEvents(
      [legacyMsg('u1', 'user', 'hello'), legacyMsg('a1', 'assistant', 'world')],
      events
    );
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.legacyCounts).toEqual({ messageCount: 2, roundCount: 1 });
    expect(report.derivedCounts).toEqual({ messageCount: 2, roundCount: 1 });
  });

  test('log-only 事件不产生额外派生消息', () => {
    const withLogOnly = [
      ...events,
      ev(5, 'session/title', { title: 'T', source: 'final' }),
      ev(6, 'context/steering', { text: 'steer', source: 'user' }),
    ];
    const report = compareLegacyMessagesWithKernelEvents(
      [legacyMsg('u1', 'user', 'hello'), legacyMsg('a1', 'assistant', 'world')],
      withLogOnly
    );
    expect(report.ok).toBe(true);
  });

  test('定位 missing/extra/role/content/counts 差异', () => {
    const report = compareLegacyMessagesWithKernelEvents(
      [
        legacyMsg('u1', 'user', 'different'),
        legacyMsg('missing', 'user', 'gone'),
        legacyMsg('a1', 'user', 'world'),
      ],
      events
    );
    expect(report.ok).toBe(false);
    const kinds = report.issues.map((i) => i.kind);
    expect(kinds).toContain('content-mismatch');
    expect(kinds).toContain('missing-in-derived');
    expect(kinds).toContain('role-mismatch');
    expect(kinds).toContain('counts-mismatch');
    expect(
      report.issues.find((i) => i.kind === 'missing-in-derived')?.messageId
    ).toBe('missing');
    expect(
      report.issues.find((i) => i.kind === 'role-mismatch')?.messageId
    ).toBe('a1');
  });

  test('派生多出的消息报告 extra-in-derived', () => {
    const report = compareLegacyMessagesWithKernelEvents(
      [legacyMsg('u1', 'user', 'hello')],
      events
    );
    expect(report.ok).toBe(false);
    expect(report.issues.map((i) => [i.kind, i.messageId])).toContainEqual([
      'extra-in-derived',
      'a1',
    ]);
  });
});
