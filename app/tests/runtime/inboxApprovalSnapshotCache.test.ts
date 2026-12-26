import { describe, expect, it } from 'bun:test';
import { InboxManager } from '@openliri/service/runtime/InboxManager';

function base(over: Record<string, unknown> = {}) {
  return {
    sessionId: 'sess-approval-cache',
    type: 'approval' as const,
    title: '工具审批: bash',
    message: '是否允许执行？',
    options: ['approve', 'deny'],
    offlineCapable: true,
    source: 'permission',
    ...over,
  };
}

describe('InboxManager.getApprovalSnapshot 审批快照缓存', () => {
  it('命中缓存、includeRecent 复用，reply 后按写版本失效刷新', async () => {
    const manager = new InboxManager(':memory:');
    const item = await manager.submit(base());
    let listCalls = 0;
    const originalList = manager.list.bind(manager);
    manager.list = (async (params) => {
      listCalls += 1;
      return originalList(params);
    }) as typeof manager.list;

    const first = await manager.getApprovalSnapshot(item.sessionId, false);
    expect(first.pending.map((i) => i.id)).toEqual([item.id]);
    expect(listCalls).toBe(1);

    const second = await manager.getApprovalSnapshot(item.sessionId, false);
    expect(second.pending.map((i) => i.id)).toEqual([item.id]);
    expect(listCalls).toBe(1);

    const withRecent = await manager.getApprovalSnapshot(item.sessionId, true);
    expect(withRecent.recent.length).toBeGreaterThan(0);
    const callsAfterRecent = listCalls;
    await manager.getApprovalSnapshot(item.sessionId, true);
    expect(listCalls).toBe(callsAfterRecent);

    await manager.reply(item.id, 'approve');
    const afterReply = await manager.getApprovalSnapshot(item.sessionId, false);
    expect(afterReply.pending).toHaveLength(0);
    expect(listCalls).toBeGreaterThan(callsAfterRecent);
  });
});
