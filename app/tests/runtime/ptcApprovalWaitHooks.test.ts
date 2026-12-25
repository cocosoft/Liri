/**
 * PTC 子调用审批等待（Phase 3，opt-in）— 审批卡标记与续跑抑制。
 */
import { describe, expect, it } from 'bun:test';
import { buildToolApprovalCard } from '@openliri/infra/permission/toolApprovalSubmission';
import { shouldTriggerChatResumeAfterResolution } from '@openliri/service/runtime/approvalResolutionHooks';

function cardItem(metadata: Record<string, unknown>) {
  return {
    id: 'inbox-ptc',
    sessionId: 'sess-ptc',
    type: 'approval',
    source: 'permission',
    metadata,
  } as never;
}

describe('PTC 子调用审批等待 hooks', () => {
  it('审批卡 metadata 携带 ptcSubcall 标记（仅显式开启时）', () => {
    const marked = buildToolApprovalCard({
      toolOrName: 'file_write',
      input: { path: '/ws/a', content: 'x' },
      sessionId: 'sess-ptc',
      toolCallId: 'parent:ptc:1',
      ptcSubcall: true,
    });
    expect(marked.metadata.ptcSubcall).toBe(true);

    const normal = buildToolApprovalCard({
      toolOrName: 'file_write',
      input: { path: '/ws/a', content: 'x' },
      sessionId: 'sess-ptc',
      toolCallId: 'parent:ptc:2',
    });
    expect(normal.metadata.ptcSubcall).toBeUndefined();
  });

  it('ptcSubcall 卡批准/拒绝均不触发会话续跑', () => {
    expect(
      shouldTriggerChatResumeAfterResolution(
        cardItem({ ptcSubcall: true }),
        'approve'
      )
    ).toBe(false);
    expect(
      shouldTriggerChatResumeAfterResolution(
        cardItem({ ptcSubcall: true }),
        'deny'
      )
    ).toBe(false);
    expect(
      shouldTriggerChatResumeAfterResolution(cardItem({}), 'approve')
    ).toBe(true);
  });
});
