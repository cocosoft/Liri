/**
 * O2-3：注意力优先跨会话聚合（纯函数）
 */
import { describe, expect, it } from 'bun:test';
import { buildCockpitSnapshot } from '../../../src/tasks/cockpit/cockpitSnapshot';
import { buildCockpitAttention } from '../../../src/tasks/cockpit/cockpitAttention';

describe('O2-3 buildCockpitAttention', () => {
  it('聚合 work_item person 分组 + pending Inbox，保留 stage/原因/会话/勾稽 id', () => {
    const snapshot = buildCockpitSnapshot(
      [
        {
          id: 'w-review',
          title: '待验收报告',
          facts: {
            latestAssignment: { state: 'ended', report: 'ready' },
          },
          sessionId: 's-review',
          lastAction: '报告已就绪',
        },
        {
          id: 'w-blocked',
          title: '等待授权',
          facts: {
            latestAssignment: { state: 'ended', report: 'blocked' },
          },
        },
        {
          id: 'w-working',
          title: '执行中',
          facts: { latestAssignment: { state: 'running' } },
        },
      ],
      1000
    );

    const attention = buildCockpitAttention({
      groups: snapshot.groups,
      workItemTaskIds: new Map([
        ['w-review', 'pdca_review'],
        ['w-blocked', 'pdca_blocked'],
      ]),
      inboxItems: [
        {
          id: 'inbox-approval',
          type: 'approval',
          title: '批准执行 bash',
          message: '允许运行命令？',
          sessionId: 's-approval',
          createdAt: 900,
          metadata: {
            attentionQuestion: '是否允许执行 npm test？',
            ticketId: 'w-blocked',
            attentionSourceMessageId: 'msg-7',
            attentionWaitingOn: 'human',
            attentionActions: [
              { id: 'approve', label: '批准' },
              { id: 'deny', label: '拒绝' },
            ],
          },
        },
        {
          id: 'inbox-question',
          type: 'question',
          title: '需要补充信息',
          message: '请提供目标分支',
          sessionId: 's-question',
          createdAt: 950,
        },
      ],
    });

    expect(attention.map((a) => a.id)).toEqual([
      'work_item:w-review',
      'work_item:w-blocked',
      'inbox:inbox-approval',
      'inbox:inbox-question',
    ]);
    expect(attention[0]).toMatchObject({
      source: 'work_item',
      workItemId: 'w-review',
      title: '待验收报告',
      stage: 'person:review',
      reason: '报告已就绪',
      sessionId: 's-review',
      taskId: 'pdca_review',
    });
    expect(attention[1]).toMatchObject({
      source: 'work_item',
      workItemId: 'w-blocked',
      stage: 'person:blocked',
      taskId: 'pdca_blocked',
    });
    expect(attention[2]).toMatchObject({
      source: 'inbox',
      inboxId: 'inbox-approval',
      stage: 'approval',
      reason: '是否允许执行 npm test？',
      sessionId: 's-approval',
      workItemId: 'w-blocked',
      taskId: 'pdca_blocked',
      createdAt: 900,
      sourceMessageId: 'msg-7',
      waitingOn: 'human',
      actions: [
        { id: 'approve', label: '批准' },
        { id: 'deny', label: '拒绝' },
      ],
    });
    expect(attention[3]).toMatchObject({
      source: 'inbox',
      reason: '请提供目标分支',
    });
  });

  it('健康态不输出：无 person 分组且无 Inbox ⇒ []', () => {
    const snapshot = buildCockpitSnapshot(
      [{ id: 'w-working', facts: { latestAssignment: { state: 'running' } } }],
      1000
    );
    expect(buildCockpitAttention({ groups: snapshot.groups })).toEqual([]);
  });

  it('系统问题阈值：失败尝试 <3 不进入注意力；≥3 进入并带 attempts/原因', () => {
    const snapshot = buildCockpitSnapshot([], 1000);
    const attention = buildCockpitAttention({
      groups: snapshot.groups,
      systemProblems: [
        {
          kind: 'reply',
          key: 'feishu:inbox-1',
          attempts: 3,
          lastError: 'boom',
          updatedAt: 100,
        },
        {
          kind: 'notice',
          key: 'dropped',
          attempts: 2,
          updatedAt: 90,
        },
      ],
    });
    expect(attention).toEqual([
      {
        id: 'system:reply:feishu:inbox-1',
        source: 'system',
        title: 'reply · feishu:inbox-1',
        stage: 'system_problem',
        reason: 'boom',
        attempts: 3,
        updatedAt: 100,
      },
    ]);
  });
});
