import { beforeEach, describe, expect, it } from 'bun:test';
import {
  extractEventFromLine,
  getOversizedLineStats,
  resetOversizedLineStatsForTest,
  splitJsonLine,
} from '@modules/session/storage/eventLineParse';
import { MAX_EVENT_BYTES } from '@modules/session/storage/eventSizeGuard';

beforeEach(() => {
  resetOversizedLineStatsForTest();
});

function makeLine(content: string): string {
  return JSON.stringify({
    type: 'user/message',
    schemaVersion: 1,
    seq: 1,
    time: 1,
    sessionId: 's1',
    data: { content, messageId: 'm1' },
  });
}

describe('Phase 40：超大事件行前置判定', () => {
  it('splitJsonLine 对超过 MAX_EVENT_BYTES 的行不解析并计数', () => {
    const line = makeLine('x'.repeat(MAX_EVENT_BYTES + 1));
    expect(splitJsonLine(line)).toEqual([]);
    expect(getOversizedLineStats().count).toBe(1);
  });

  it('extractEventFromLine 对超大行返回 unreadable 且不 JSON.parse', () => {
    const line = makeLine('x'.repeat(MAX_EVENT_BYTES + 1));
    const parsed = extractEventFromLine(line);
    expect(parsed.events).toEqual([]);
    expect(parsed.invalid).toBe('unreadable');
    expect(parsed.invalidEvent?.reason).toContain('oversized');
    expect(getOversizedLineStats().count).toBe(1);
  });

  it('8MB 以内的正常大行保持可解析语义', () => {
    const line = makeLine('x'.repeat(100 * 1024));
    const parsed = extractEventFromLine(line);
    expect(parsed.events).toHaveLength(1);
    expect(parsed.invalid).toBeUndefined();
    expect(getOversizedLineStats().count).toBe(0);
  });
});
