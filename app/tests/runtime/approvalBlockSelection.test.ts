// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// P3-1（2026-11-06）回归锁：已处理/已过期审批块在**同一回合窗口内**仍要合成。
//
// 真机 `session_mw458fpp3ea32a050e`：卡片一旦被批准/过期，读消息时整块消失，
// 而助手消息里"请在审批卡中批准"的文字还在 ⇒ 用户「没看到命令审批卡」。

import { describe, expect, it } from 'bun:test';
import {
  APPROVAL_BLOCK_LOOKBACK_MS,
  APPROVAL_BLOCK_MAX_RESOLVED,
  collectPresentPendingInboxIds,
  messagesHaveApprovalSurface,
  mergeApprovalBlocks,
  refreshPresentApprovalBlocks,
  resolveApprovalHostIndex,
  selectApprovalItemsForBlocks,
  selectResolvedApprovalsLinkedToToolCalls,
} from '@openliri/service/runtime/api/approvalBlockSelection';

type Item = { id: string; status: string; createdAt: number };
const NOW = 1_000_000_000_000;

function item(id: string, status: string, ageMs: number): Item {
  return { id, status, createdAt: NOW - ageMs };
}

describe('selectApprovalItemsForBlocks', () => {
  it('pending 全量 + 窗口内 replied/expired；窗口外与其它状态剔除', () => {
    const pending = [item('p1', 'pending', 60_000)];
    const recent = [
      item('r1', 'replied', 120_000),
      item('e1', 'expired', 180_000),
      item('old', 'expired', APPROVAL_BLOCK_LOOKBACK_MS + 1),
      item('proc', 'processing', 30_000),
      item('dis', 'dismissed', 30_000),
      item('p1', 'pending', 60_000),
    ];

    const selected = selectApprovalItemsForBlocks({
      pending,
      recent,
      anchorMs: NOW,
    });

    expect(selected.map((i) => i.id)).toEqual(['e1', 'r1', 'p1']);
  });

  it('按创建时间升序（与创建顺序一致）', () => {
    const selected = selectApprovalItemsForBlocks({
      pending: [item('b', 'pending', 1000)],
      recent: [item('a', 'replied', 3000), item('c', 'expired', 2000)],
      anchorMs: NOW,
    });
    expect(selected.map((i) => i.id)).toEqual(['a', 'c', 'b']);
  });

  it('已处理项数量封顶（防历史噪声）', () => {
    const recent = Array.from(
      { length: APPROVAL_BLOCK_MAX_RESOLVED + 5 },
      (_, i) => item(`r${i}`, 'replied', 1000 + i)
    );
    const selected = selectApprovalItemsForBlocks({
      pending: [],
      recent,
      anchorMs: NOW,
    });
    expect(selected).toHaveLength(APPROVAL_BLOCK_MAX_RESOLVED);
  });

  it('空输入 ⇒ 空数组（不凭空造卡）', () => {
    expect(
      selectApprovalItemsForBlocks({ pending: [], recent: [], anchorMs: NOW })
    ).toEqual([]);
  });
});

describe('resolveApprovalHostIndex（2026-11-12：审批卡归位到发生的那一轮）', () => {
  const msgs = [
    { role: 'user', timestamp: 900 },
    { role: 'assistant', timestamp: 1000 },
    { role: 'user', timestamp: 4000 },
    { role: 'assistant', timestamp: 5000 },
  ];

  it('创建时刻落在两轮之间 ⇒ 归到之前最近的那条 assistant', () => {
    expect(resolveApprovalHostIndex(msgs, { createdAt: 3000 })).toBe(1);
  });

  it('创建时刻晚于最后一条 assistant ⇒ 归到最后一条', () => {
    expect(resolveApprovalHostIndex(msgs, { createdAt: 9000 })).toBe(3);
  });

  it('创建时刻早于全部 assistant（时钟偏差/老会话）⇒ 回退第一条 assistant', () => {
    expect(resolveApprovalHostIndex(msgs, { createdAt: 1 })).toBe(1);
  });

  it('无 assistant 消息 ⇒ -1（调用方回退 lastAssistant）', () => {
    expect(
      resolveApprovalHostIndex([{ role: 'user', timestamp: 1 }], {
        createdAt: 2,
      })
    ).toBe(-1);
  });

  it('toolCallId 命中 ⇒ 精确归位（优先于时间锚点）', () => {
    const withCalls = [
      {
        role: 'assistant',
        timestamp: 1000,
        blocks: [{ type: 'tool_call', toolCall: { id: 'call-a' } }],
      },
      {
        role: 'assistant',
        timestamp: 5000,
        blocks: [{ type: 'tool_call', toolCallId: 'call-b' }],
      },
    ];
    // 时间锚点本会选第 2 条（6000 晚于 5000），toolCallId 命中第 1 条
    expect(
      resolveApprovalHostIndex(withCalls, {
        createdAt: 6000,
        toolCallId: 'call-a',
      })
    ).toBe(0);
    expect(
      resolveApprovalHostIndex(withCalls, {
        createdAt: 1,
        toolCallId: 'call-b',
      })
    ).toBe(1);
  });

  it('toolCallId 未命中任何消息 ⇒ 回退时间锚点（不丢卡）', () => {
    expect(
      resolveApprovalHostIndex(msgs, { createdAt: 3000, toolCallId: 'nope' })
    ).toBe(1);
  });
});

describe('refreshPresentApprovalBlocks', () => {
  const inboxBlock = (inboxId: string, status: string) => ({
    id: `b-${inboxId}`,
    type: 'inbox',
    content: '',
    inboxData: { inboxId, status },
  });

  it('已落块的项 ⇒ 就地刷新状态，且不计入 missing（不重复合成）', () => {
    const msg = { id: 'm1', blocks: [inboxBlock('ib-1', 'pending')] };
    const { missing, updatedMessages } = refreshPresentApprovalBlocks(
      [msg],
      [{ id: 'ib-1', status: 'replied' }]
    );

    expect(missing).toEqual([]);
    expect(updatedMessages).toBe(1);
    const data = (msg.blocks[0] as { inboxData: { status: string } }).inboxData;
    expect(data.status).toBe('replied');
  });

  it('未落块的项 ⇒ 进 missing；已有块不受影响', () => {
    const kept = inboxBlock('ib-1', 'expired');
    const msg = { id: 'm1', blocks: [kept] };
    const { missing, updatedMessages } = refreshPresentApprovalBlocks(
      [msg],
      [
        { id: 'ib-1', status: 'expired' },
        { id: 'ib-2', status: 'expired' },
      ]
    );

    expect(missing).toEqual(['ib-2']);
    // 状态没变 ⇒ 不重写该消息
    expect(updatedMessages).toBe(0);
    expect(msg.blocks[0]).toBe(kept);
  });

  it('卡片落较早消息 ⇒ 只改那一处，不搬到最新消息', () => {
    const first = { id: 'm1', blocks: [inboxBlock('ib-1', 'pending')] };
    const second = { id: 'm2', blocks: [{ id: 'b1', type: 'text' }] };
    const { missing, updatedMessages } = refreshPresentApprovalBlocks(
      [first, second],
      [{ id: 'ib-1', status: 'expired' }]
    );

    expect(missing).toEqual([]);
    expect(updatedMessages).toBe(1);
    expect(second.blocks).toHaveLength(1);
    const data = (first.blocks[0] as { inboxData: { status: string } })
      .inboxData;
    expect(data.status).toBe('expired');
  });

  it('无 blocks 的消息与非 inbox 块原样跳过', () => {
    const texts = [{ id: 'm1', blocks: [{ id: 'b1', type: 'text' }] }];
    const { missing, updatedMessages } = refreshPresentApprovalBlocks(texts, [
      { id: 'ib-9', status: 'replied' },
    ]);
    expect(missing).toEqual(['ib-9']);
    expect(updatedMessages).toBe(0);
  });
});

/**
 * 2026-11-17（用户实测：审批已过期却长期显示「等待审批」，且无审批面板）。
 *
 * 读时合成的窗口口径（2h）会让**窗口外**的已处理卡整块消失；工具卡上的
 * `pendingApproval` 因审批过期不写终态结果而残留 ⇒ 前端永远等一张看不见的卡。
 * 修法：绑定 `toolCallId` 的已处理项不受窗口限制（可按 toolCallId 精确归位）。
 */
describe('selectResolvedApprovalsLinkedToToolCalls（窗口外也合成，2026-11-17）', () => {
  type LinkedItem = Item & { metadata?: { toolCallId?: string } };
  const linked = (
    id: string,
    status: string,
    ageMs: number,
    toolCallId?: string
  ): LinkedItem => ({
    ...item(id, status, ageMs),
    ...(toolCallId ? { metadata: { toolCallId } } : {}),
  });

  it('窗口外的 expired / replied 且带 toolCallId ⇒ 纳入（这是残留修复的关键）', () => {
    const selected = selectResolvedApprovalsLinkedToToolCalls({
      recent: [
        linked(
          'old-expired',
          'expired',
          APPROVAL_BLOCK_LOOKBACK_MS + 1,
          'tc-1'
        ),
        linked(
          'old-replied',
          'replied',
          APPROVAL_BLOCK_LOOKBACK_MS + 2,
          'tc-2'
        ),
      ],
    });
    expect(selected.map((i) => i.id)).toEqual(['old-replied', 'old-expired']);
  });

  it('无 toolCallId / 仍 pending / 其它状态 ⇒ 不纳入（避免历史噪声与误判）', () => {
    const selected = selectResolvedApprovalsLinkedToToolCalls({
      recent: [
        linked('no-call', 'expired', 1000),
        linked('pending', 'pending', 1000, 'tc-3'),
        linked('processing', 'processing', 1000, 'tc-4'),
      ],
    });
    expect(selected).toEqual([]);
  });

  it('数量封顶：保留最新的 N 条（防超长历史一次全部合成）', () => {
    const recent = Array.from(
      { length: APPROVAL_BLOCK_MAX_RESOLVED + 3 },
      (_, i) => linked(`r${i}`, 'expired', 10_000 - i, `tc-${i}`)
    );
    const selected = selectResolvedApprovalsLinkedToToolCalls({ recent });
    expect(selected).toHaveLength(APPROVAL_BLOCK_MAX_RESOLVED);
    // 保留最新的（本组里 i 越大越新）⇒ 末位是最后一条
    expect(selected[selected.length - 1].id).toBe(
      `r${APPROVAL_BLOCK_MAX_RESOLVED + 2}`
    );
  });
});

describe('mergeApprovalBlocks（按 id 去重 + 升序）', () => {
  it('两批合并去重，且以 `createdAt` 升序输出', () => {
    const merged = mergeApprovalBlocks(
      [item('b', 'pending', 2000)],
      [item('a', 'expired', 3000), item('b', 'pending', 2000)]
    );
    expect(merged.map((i) => i.id)).toEqual(['a', 'b']);
  });
});

/**
 * 2026-11-24（真机 `session_mwpj4amge75a67ec4f`：审批已处理/已过期，重启后仍「待审批」）：
 * 追加式投影里残留的 pending 卡必须能被识别出来，供读路径按 id 回查后端真实状态。
 */
describe('collectPresentPendingInboxIds（陈旧 pending 卡识别）', () => {
  it('只收集 inbox 块且落盘态为 pending 的 id（去重）', () => {
    const ids = collectPresentPendingInboxIds([
      {
        blocks: [
          { type: 'inbox', inboxData: { inboxId: 'a', status: 'pending' } },
          { type: 'inbox', inboxData: { inboxId: 'a', status: 'pending' } },
          { type: 'inbox', inboxData: { inboxId: 'b', status: 'replied' } },
          // 非 inbox 块即使带 inboxData 也不参与
          { type: 'tool_call', inboxData: { inboxId: 'c', status: 'pending' } },
        ],
      },
      { blocks: undefined },
      {
        blocks: [
          { type: 'inbox', inboxData: { inboxId: 'd', status: 'pending' } },
        ],
      },
    ]);
    expect(ids.sort()).toEqual(['a', 'd']);
  });
});

describe('messagesHaveApprovalSurface（读时审批查询降载判据）', () => {
  it('普通消息返回 false；inbox 块/awaiting_approval 标记返回 true', () => {
    expect(
      messagesHaveApprovalSurface([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok', blocks: [{ type: 'text' }] },
      ])
    ).toBe(false);
    expect(
      messagesHaveApprovalSurface([
        { role: 'assistant', blocks: [{ type: 'inbox' }] },
      ])
    ).toBe(true);
    expect(
      messagesHaveApprovalSurface([
        { role: 'assistant', finishReason: 'awaiting_approval' },
      ])
    ).toBe(true);
    expect(
      messagesHaveApprovalSurface([
        {
          role: 'assistant',
          metadata: { terminationReason: 'awaiting_approval' },
        },
      ])
    ).toBe(true);
  });
});
