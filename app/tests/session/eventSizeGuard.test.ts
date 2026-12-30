/**
 * #2609 回归：事件写入侧体量守卫（> MAX_EVENT_BYTES 拒收，不落成超大行）。
 */
import { describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import {
  MAX_EVENT_BYTES,
  serializeEventLineForAppend,
} from '@modules/session/storage/eventSizeGuard';

function ev(content: string): LiriEvent {
  return {
    type: 'assistant/text-batch',
    schemaVersion: 1,
    seq: 1,
    time: 1_000,
    sessionId: 'sess-size-guard',
    data: { content },
  } as unknown as LiriEvent;
}

describe('eventSizeGuard 写入侧上限（#2609）', () => {
  it('超过 MAX_EVENT_BYTES 的事件被拒收（返回 null，不写超大行）', () => {
    const huge = 'x'.repeat(MAX_EVENT_BYTES + 1024);
    expect(serializeEventLineForAppend('sess-size-guard', ev(huge))).toBeNull();
  });

  it('8MB 以内的事件正常序列化为单行 JSONL', () => {
    const line = serializeEventLineForAppend('sess-size-guard', ev('hello'));
    expect(line).not.toBeNull();
    expect(line!.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(line!.trim()) as LiriEvent;
    expect(parsed.type).toBe('assistant/text-batch');
  });
});
