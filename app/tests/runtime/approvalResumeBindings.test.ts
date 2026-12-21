/**
 * 审批续跑绑定队列（2026-12-21）：并发批次不丢失绑定；清理后不残留。
 */
import { describe, expect, it } from 'bun:test';
import {
  bindingFromInboxItem,
  clearResumeBindings,
  enqueueResumeBinding,
  takeResumeBinding,
} from '@openliri/service/runtime/approvalResumeBindings';

describe('approvalResumeBindings：按会话队列', () => {
  it('连续入队两张卡 ⇒ 消费时合并同一回合的绑定（不丢后到项）', () => {
    const sid = 'sess-bind-queue';
    const first = bindingFromInboxItem({
      id: 'ib-1',
      metadata: { toolCallId: 'tc-1', turn: 3 },
    });
    const second = bindingFromInboxItem({
      id: 'ib-2',
      metadata: { toolCallId: 'tc-2', turn: 3 },
    });
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    enqueueResumeBinding(sid, first!);
    enqueueResumeBinding(sid, second!);

    const merged = takeResumeBinding(sid);
    expect(merged).toEqual({ inboxId: 'ib-1', toolCallId: 'tc-1', turn: 3 });
    // 消费后队列清空
    expect(takeResumeBinding(sid)).toBeUndefined();
  });

  it('clearResumeBindings 丢弃未消费队列；不同会话互不影响', () => {
    const a = 'sess-bind-a';
    const b = 'sess-bind-b';
    enqueueResumeBinding(a, { inboxId: 'ib-a', turn: 1 });
    enqueueResumeBinding(b, { inboxId: 'ib-b', turn: 2 });
    clearResumeBindings(a);
    expect(takeResumeBinding(a)).toBeUndefined();
    expect(takeResumeBinding(b)).toEqual({ inboxId: 'ib-b', turn: 2 });
  });

  it('缺 toolCallId 与 turn 的卡不产生绑定', () => {
    expect(bindingFromInboxItem({ id: 'ib-x', metadata: {} })).toBeUndefined();
  });
});
