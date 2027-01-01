/**
 * Issue #2811：会话详情/列表/current 的顶层计数与 metadata 必须同源。
 */
import { describe, expect, it } from 'bun:test';
import { syncSessionCountMetadata } from '../../src/runtime/api/sessionAgentOpsSupport';

describe('syncSessionCountMetadata (#2811)', () => {
  it('以 canonical counts 覆盖 metadata 中的旧 roundCount/messageCount', () => {
    const synced = syncSessionCountMetadata(
      { roundCount: 6, messageCount: 9, totalMessages: 409, title: 't' },
      { roundCount: 4, messageCount: 7 }
    );
    expect(synced.roundCount).toBe(4);
    expect(synced.messageCount).toBe(7);
    expect(synced.totalMessages).toBe(409);
    expect(synced.title).toBe('t');
  });
});
