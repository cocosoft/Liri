// MIT License
// Copyright (c) 2026 190615273@qq.com
// 派生器单元测试：事件聚合 + 投影覆盖 + 排序（Phase 2 P2-1/P2-4）

import { describe, expect, it, spyOn } from 'bun:test';
import { deriveMessagesFromEvents } from '@modules/session/storage/EventMessageDeriver';
import { deriveSessionStats } from '@modules/session/storage/EventMessageDeriver';
import type { LiriEvent } from '@modules/session/types/events';
import type { DerivedMessage } from '@modules/session/storage/EventMessageDeriver';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type: type as never,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq * 1000,
    sessionId: 's1',
    data: data as never,
  };
}

function proj(
  id: string,
  content: string,
  lastEventSeq?: number
): DerivedMessage {
  return { id, role: 'assistant', content, timestamp: 1, lastEventSeq };
}

describe('deriveMessagesFromEvents', () => {
  it('v1 事件按 messageId 归组聚合 text/thinking/tool_call', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: '你好', messageId: 'msg-1' }),
      ev(2, 'turn/start', { turn: 1 }),
      ev(3, 'assistant/thinking', { content: '思考', messageId: 'msg-2' }),
      ev(4, 'assistant/text', { content: '你好，', messageId: 'msg-2' }),
      ev(5, 'assistant/text', { content: '我是 Liri', messageId: 'msg-2' }),
      ev(6, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'file_read',
        args: { path: '/a' },
        messageId: 'msg-2',
        callSeq: 6,
      }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.length).toBe(2);

    const user = messages.find((m) => m.id === 'msg-1');
    expect(user?.role).toBe('user');
    expect(user?.content).toBe('你好');

    const asst = messages.find((m) => m.id === 'msg-2');
    expect(asst?.content).toBe('你好，我是 Liri');
    // FIX(2026-08-23)：text/thinking 流式 delta 合并到相邻同类型 block——
    // 两个 text chunk 合并为 1 块，最终 thinking / text(合并) / tool_call 共 3 块
    const types = asst?.blocks?.map((b) => b.type);
    expect(types).toEqual(['thinking', 'text', 'tool_call']);
    const textBlock = asst?.blocks?.find((b) => b.type === 'text');
    expect(textBlock?.content).toBe('你好，我是 Liri');
    expect(asst?.tool_calls?.[0]?.id).toBe('tc-1');
  });

  it('F-2 聚合批事件 assistant/text-batch 与逐条 text 按 seq 展开语义一致', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: 'hi', messageId: 'msg-1' }),
      ev(2, 'turn/start', { turn: 1 }),
      ev(3, 'assistant/text', { content: '第一段', messageId: 'msg-2' }),
      ev(4, 'assistant/text-batch', {
        content: '第二段（聚合批）',
        messageId: 'msg-2',
      }),
      ev(5, 'assistant/text-batch', { content: '第三段', messageId: 'msg-2' }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    const asst = messages.find((m) => m.id === 'msg-2');
    // 内容按 seq 顺序全量拼接（所见即所存）
    expect(asst?.content).toBe('第一段第二段（聚合批）第三段');
    // 相邻 text/text-batch 合并为单个 text block（不碎片化）
    const types = asst?.blocks?.map((b) => b.type);
    expect(types).toEqual(['text']);
    const textBlock = asst?.blocks?.find((b) => b.type === 'text');
    expect(textBlock?.content).toBe('第一段第二段（聚合批）第三段');
  });

  it('投影 lastEventSeq 更新但 blocks 为空（审批续跑轮）⇒ 保留事件聚合的 todo 等富块', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: '生成文档', messageId: 'u1' }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'todo_write',
        args: {},
        messageId: 'a1',
      }),
      ev(3, 'assistant/todo', {
        action: 'write',
        taskCard: {
          title: '任务计划',
          status: 'done',
          planId: 'plan-1',
          tasks: [
            { id: 't1', name: '生成', status: 'completed', dependsOn: [] },
            { id: 't2', name: '导出', status: 'completed', dependsOn: [] },
          ],
        },
      }),
      ev(4, 'assistant/text', { content: '全部完成', messageId: 'a1' }),
    ];
    const projections: DerivedMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: '全部完成',
        timestamp: 1,
        lastEventSeq: 4,
        metadata: { tool_calls: [] },
        blocks: [],
      },
    ];
    const messages = deriveMessagesFromEvents(events, projections);
    const asst = messages.find((m) => m.id === 'a1');
    const todo = asst?.blocks?.find((b) => b.type === 'todo');
    expect(todo).toBeDefined();
    expect((todo?.taskCard as { status?: string })?.status).toBe('done');
    expect(asst?.blocks?.some((b) => b.type === 'tool_call')).toBe(true);
  });

  it('同一 planId 的任务卡跨多消息派生 ⇒ 只保留最新一张（旧 1/3 卡不再残留）', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: '生成文档', messageId: 'u1' }),
      ev(2, 'assistant/todo', {
        action: 'write',
        taskCard: {
          title: '任务计划',
          status: 'executing',
          planId: 'plan-dup',
          tasks: [
            { id: 't1', name: '生成', status: 'in_progress', dependsOn: [] },
          ],
        },
      }),
      ev(3, 'assistant/tool_call', {
        toolCallId: 'tc-1',
        name: 'todo_write',
        args: {},
        messageId: 'a2',
      }),
      ev(4, 'assistant/todo', {
        action: 'write',
        taskCard: {
          title: '任务计划',
          status: 'done',
          planId: 'plan-dup',
          tasks: [
            { id: 't1', name: '生成', status: 'completed', dependsOn: [] },
          ],
        },
      }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    const todoCards = messages.flatMap((m) =>
      (m.blocks ?? []).filter((b) => b.type === 'todo')
    );
    expect(todoCards).toHaveLength(1);
    expect(
      (
        todoCards[0]?.taskCard as {
          status?: string;
          tasks?: Array<{ status?: string }>;
        }
      )?.status
    ).toBe('done');
    expect(
      (todoCards[0]?.taskCard as { tasks?: Array<{ status?: string }> })
        ?.tasks?.[0]?.status
    ).toBe('completed');
  });

  // 2026-11-18（真机 `c2c_9FF0D4BE58D7363BD09464E699C1154A`，QQ 通道会话）：
  // `execution/*` 事件带**入站用户消息 id**，却在回合结束后落盘 ⇒ 旧实现把它计入
  // `maxChunkSeq`，用户消息排序键大于自己的回复（实测 14 > 9 …，8 轮全翻转）⇒ Web 页乱序。
  it('execution/* 事件不参与排序：用户消息不得排到其回复之后', () => {
    const events: LiriEvent[] = [
      ev(3, 'user/message', { content: '在?', messageId: 'u1' }),
      ev(9, 'assistant/text', { content: '在。', messageId: 'a1' }),
      ev(12, 'execution/status_changed', {
        messageId: 'u1',
        status: 'completed',
      }),
      ev(14, 'execution/status_changed', { messageId: 'u1', status: 'idle' }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(messages[0]?.role).toBe('user');
    // 排序键仍取用户消息自身事件（3），不被后续执行生命周期事件抬到 14
    expect(messages[0]?.lastEventSeq).toBe(3);
  });

  // 2026-11-18（H1 方案 B）：排序键改为**首事件 seq**。用"首/末序相反"的两条消息
  // 把语义钉死：旧实现按 lastEventSeq 会得到 [B, A]，新实现必须 [A, B]。
  it('排序按首事件 seq：首/末序相反时以首事件为准', () => {
    const events: LiriEvent[] = [
      ev(5, 'assistant/text', { content: 'A1', messageId: 'A' }),
      ev(10, 'assistant/text', { content: 'B1', messageId: 'B' }),
      ev(12, 'assistant/text', { content: 'B2', messageId: 'B' }),
      ev(20, 'assistant/text', { content: 'A2', messageId: 'A' }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.map((m) => m.id)).toEqual(['A', 'B']);
    // 两个键都要如实给出：firstEventSeq 排序、lastEventSeq 版本/墓碑
    expect(messages[0]?.firstEventSeq).toBe(5);
    expect(messages[0]?.lastEventSeq).toBe(20);
    expect(messages[1]?.firstEventSeq).toBe(10);
    expect(messages[1]?.lastEventSeq).toBe(12);
  });

  it('D-1 session/summary 事件不派生消息、不影响消息计数（检索/日志用）', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: 'hi', messageId: 'm1' }),
      ev(2, 'assistant/text', { content: '答', messageId: 'm2' }),
      ev(3, 'session/summary', {
        content: '此前完成 AI-AGENT 前沿动态调研并产出 HTML 日报',
        keywords: ['AI-AGENT', '日报'],
        sourceEventSeqs: [1, 2],
      }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.length).toBe(2); // user + assistant（摘要不派生消息）
    const allText = JSON.stringify(messages);
    expect(allText).not.toContain('HTML 日报');
  });

  it('投影 lastEventSeq ≥ maxChunkSeq 时用投影覆盖（省拼接）', () => {
    const events: LiriEvent[] = [
      ev(1, 'assistant/text', { content: '旧内容', messageId: 'msg-2' }),
      ev(2, 'assistant/text', { content: '补充', messageId: 'msg-2' }),
    ];
    const projections = [proj('msg-2', '投影完整内容', 5)];
    const messages = deriveMessagesFromEvents(events, projections);
    const asst = messages.find((m) => m.id === 'msg-2');
    expect(asst?.content).toBe('投影完整内容');
    // 投影覆盖时 blocks 用投影的（无 events 拼块）
    expect(asst?.blocks?.length ?? 0).toBe(0);
  });

  it('投影旧（lastEventSeq < maxChunkSeq）时保留 events 聚合', () => {
    const events: LiriEvent[] = [
      ev(1, 'assistant/text', { content: '新内容', messageId: 'msg-2' }),
    ];
    const projections = [proj('msg-2', '旧投影', 0)];
    const messages = deriveMessagesFromEvents(events, projections);
    const asst = messages.find((m) => m.id === 'msg-2');
    expect(asst?.content).toBe('新内容');
  });

  it('BUG-G：投影旧但 metadata 只在投影侧 ⇒ 元数据仍透出（内容仍以事件为准）', () => {
    const events: LiriEvent[] = [
      ev(1, 'assistant/text', { content: '兜底文案', messageId: 'msg-2' }),
    ];
    const projections: DerivedMessage[] = [
      {
        ...proj('msg-2', '兜底文案', 0),
        metadata: { emptyOutputFallback: true },
      },
    ];
    const messages = deriveMessagesFromEvents(events, projections);
    const asst = messages.find((m) => m.id === 'msg-2');
    expect(asst?.content).toBe('兜底文案');
    expect(asst?.metadata).toEqual({ emptyOutputFallback: true });
  });

  it('BUG-G 负向：无投影 ⇒ 不伪造 metadata', () => {
    const events: LiriEvent[] = [
      ev(1, 'assistant/text', { content: '正文', messageId: 'msg-2' }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    expect(messages[0]?.metadata).toBeUndefined();
  });

  it('纯投影消息（events 无 chunk）直接取投影', () => {
    const events: LiriEvent[] = [];
    const projections = [proj('msg-9', '纯投影消息', 10)];
    const messages = deriveMessagesFromEvents(events, projections);
    expect(messages.length).toBe(1);
    expect(messages[0].content).toBe('纯投影消息');
  });

  it('排序：首事件 seq 升序，纯投影按 lastEventSeq 插入', () => {
    const events: LiriEvent[] = [
      ev(10, 'assistant/text', { content: 'B', messageId: 'msg-b' }),
      ev(2, 'assistant/text', { content: 'A', messageId: 'msg-a' }),
    ];
    const projections = [proj('msg-z', 'Z', 20)];
    const messages = deriveMessagesFromEvents(events, projections);
    expect(messages.map((m) => m.id)).toEqual(['msg-a', 'msg-b', 'msg-z']);
  });

  /**
   * 2026-09-22 根因修复的守门用例（真机实证：`session_mub9t9o0h7x2i9ac6rj` 第 906 条
   * assistant 记录 `content`=120 字符，而同条 `blocks` 正文=2758 字符）。
   *
   * 修复前 `content: proj.content || agg.content` 以"非空"为判据 ⇒ 流式前导短桩会覆盖
   * 事件侧聚合出的完整正文 ⇒ 模型看到的该轮答复近乎空壳 ⇒ 下一轮从头重写（复读）。
   */
  it('投影正文是流式前导短桩时 ⇒ 取事件聚合的完整正文（不降级）', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: '继续', messageId: 'msg-u' }),
      ev(2, 'assistant/text', { content: '## 复审结论\n', messageId: 'msg-a' }),
      ev(3, 'assistant/text', {
        content: '第一段完整正文……（后文略）',
        messageId: 'msg-a',
      }),
    ];
    // 投影侧只留了前导短桩，但 lastEventSeq 已覆盖该消息全部事件 ⇒ 闸门通过
    const projections = [proj('msg-a', '## 复审结论\n', 3)];

    const messages = deriveMessagesFromEvents(events, projections);
    const a = messages.find((m) => m.id === 'msg-a');
    expect(a?.content.length).toBeGreaterThan('## 复审结论\n'.length);
    expect(a?.content).toContain('第一段完整正文');
  });

  it('投影 blocks 正文是流式前导短桩时 ⇒ 保留投影富块并用事件聚合完整正文替换 text 块', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: '[SWITCH5]', messageId: 'u1' }),
      ev(2, 'assistant/text-batch', { content: 'SWITCH5_', messageId: 'a1' }),
      ev(3, 'assistant/text-batch', { content: 'OK', messageId: 'a1' }),
    ];
    const projections: DerivedMessage[] = [
      {
        ...proj('a1', 'SWITCH5_OK', 3),
        blocks: [
          { id: 's1', type: 'status', content: '准备中', isStreaming: false },
          { id: 't1', type: 'text', content: 'SWITCH5_', isStreaming: false },
        ],
      },
    ];
    const messages = deriveMessagesFromEvents(events, projections);
    const a = messages.find((m) => m.id === 'a1');
    expect(a?.content).toBe('SWITCH5_OK');
    expect(a?.blocks?.find((b) => b.type === 'status')?.content).toBe('准备中');
    expect(a?.blocks?.find((b) => b.type === 'text')?.content).toBe(
      'SWITCH5_OK'
    );
  });
  it('投影正文更完整时保持投影优先（不误伤正常路径）', () => {
    const events: LiriEvent[] = [
      ev(2, 'assistant/text', { content: '短', messageId: 'msg-a' }),
    ];
    const projections = [proj('msg-a', '完整正文（投影侧更全）', 2)];

    const messages = deriveMessagesFromEvents(events, projections);
    expect(messages.find((m) => m.id === 'msg-a')?.content).toBe(
      '完整正文（投影侧更全）'
    );
  });

  // 2026-11-03 P1：终止判定（turn/end.terminationReason）随派生消息回传。
  // 真机实证：仅实时流可见，历史回放丢失该字段 ⇒ 打开会话后终止徽标消失。
  it('turn/end 带 terminationReason ⇒ 该 turn 的助手消息带上（回放可见）', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: 'hi', messageId: 'msg-1' }),
      ev(2, 'turn/start', { turn: 1 }),
      ev(3, 'assistant/text', { content: '作答', messageId: 'msg-2' }),
      ev(4, 'turn/end', {
        turn: 1,
        finishReason: 'tool_use',
        terminationReason: 'circuit_breaker',
      }),
    ];

    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.find((m) => m.id === 'msg-2')?.terminationReason).toBe(
      'circuit_breaker'
    );
    // 用户消息不属于该 turn 的收尾语义 ⇒ 不带
    expect(
      messages.find((m) => m.id === 'msg-1')?.terminationReason
    ).toBeUndefined();
  });

  it('turn/end 无 terminationReason ⇒ 不伪造该字段', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'assistant/text', { content: '作答', messageId: 'msg-2' }),
      ev(3, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];

    const messages = deriveMessagesFromEvents(events, []);
    expect(
      messages.find((m) => m.id === 'msg-2')?.terminationReason
    ).toBeUndefined();
  });

  // L5（2026-12-12）：挂起轮不写 turn/end ⇒ 刷新/回放的终态由挂起事件携带。
  it('session/suspension(suspended) 带 terminationReason ⇒ 该 turn 消息带上（刷新可见）', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'assistant/text', { content: '我先执行命令', messageId: 'msg-2' }),
      ev(3, 'session/suspension', {
        phase: 'suspended',
        turn: 1,
        suspendedAtCallSeq: 3,
        terminationReason: 'awaiting_approval',
      }),
    ];

    const messages = deriveMessagesFromEvents(events, []);
    const assistant = messages.find((m) => m.id === 'msg-2');
    // 没有 turn/end，仍能还原「等待审批」⇒ 前端可剥掉正文提示、由审批卡接管
    expect(assistant?.terminationReason).toBe('awaiting_approval');
  });

  it('后续真实 turn/end 覆盖挂起事件给出的原因（续跑跑完 ⇒ completed）', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'assistant/text', { content: '我先执行命令', messageId: 'msg-2' }),
      ev(3, 'session/suspension', {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev(4, 'session/suspension', { phase: 'resumed', turn: 1 }),
      ev(5, 'turn/end', {
        turn: 1,
        finishReason: 'stop',
        terminationReason: 'completed',
      }),
    ];

    const messages = deriveMessagesFromEvents(events, []);
    expect(messages.find((m) => m.id === 'msg-2')?.terminationReason).toBe(
      'completed'
    );
  });
});

/**
 * D4（2026-09-23，Spec `trajectory-single-source-convergence.md` v0.2）：
 * 压缩区间以 `context/compaction` 事件为**唯一权威**；`metadata.trajectoryCompactions`
 * 降级为**可重建缓存**（命中优先，冲突 ⇒ 事件胜 + warning）。
 */
describe('D4 压缩区间：事件为权威、metadata 为可重建缓存', () => {
  /** 一条压缩事件 + 三条被压缩范围内的消息 */
  const baseEvents = (): LiriEvent[] => [
    ev(1, 'user/message', { content: 'a', messageId: 'm1' }),
    ev(2, 'assistant/text', { content: 'b', messageId: 'm2' }),
    ev(3, 'user/message', { content: 'c', messageId: 'm3' }),
  ];

  it('删掉 metadata.trajectoryCompactions ⇒ 仍能由事件重建压缩区间', () => {
    const events: LiriEvent[] = [
      ...baseEvents(),
      ev(4, 'context/compaction', {
        compactedRange: { startSeq: 1, endSeq: 2 },
        summary: '事件摘要',
        summaryMessageId: 'sum-evt',
      }),
    ];

    // 不传 compactionRanges（= 会话 metadata 被删除）
    const messages = deriveMessagesFromEvents(events, []);

    // 区间 [1,2] 由事件重建：m1/m2 不回放，summary 按 endSeq 合成
    expect(messages.map((m) => m.id)).toEqual(['sum-evt', 'm3']);
    expect(messages.find((m) => m.id === 'sum-evt')?.content).toBe('事件摘要');
  });

  it('缓存可用则用：事件侧无区间时沿用 metadata 缓存（历史会话兼容）', () => {
    const messages = deriveMessagesFromEvents(baseEvents(), [], {
      compactionRanges: [
        {
          startSeq: 1,
          endSeq: 2,
          summary: '缓存摘要',
          summaryMessageId: 'sum-cache',
        },
      ],
    });

    expect(messages.map((m) => m.id)).toEqual(['sum-cache', 'm3']);
    expect(messages.find((m) => m.id === 'sum-cache')?.content).toBe(
      '缓存摘要'
    );
  });

  it('缓存为合并区间、事件为相邻多区间 ⇒ 合并后等价，不误报冲突', () => {
    const events: LiriEvent[] = [
      ...baseEvents(),
      ev(4, 'context/compaction', {
        compactedRange: { startSeq: 1, endSeq: 1 },
        summary: '第一段摘要',
        summaryMessageId: 'sum-1',
      }),
      ev(5, 'context/compaction', {
        compactedRange: { startSeq: 2, endSeq: 2 },
        summary: '第二段摘要',
        summaryMessageId: 'sum-2',
      }),
    ];
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    const messages = deriveMessagesFromEvents(events, [], {
      // 缓存只持久化合并后的区间（且不缓存 summary 正文）
      compactionRanges: [{ startSeq: 1, endSeq: 2 }],
    });

    expect(messages.map((m) => m.id)).toEqual(['sum-2', 'm3']);
    expect(
      warnSpy.mock.calls.some((c) =>
        String(c[0]).includes('压缩区间缓存与事件冲突，以事件为准')
      )
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it('缓存与事件冲突 ⇒ 事件胜（区间以事件为准）并记 warning', () => {
    const events: LiriEvent[] = [
      ...baseEvents(),
      ev(4, 'context/compaction', {
        compactedRange: { startSeq: 1, endSeq: 3 },
        summary: '事件摘要',
        summaryMessageId: 'sum-evt',
      }),
    ];
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    const messages = deriveMessagesFromEvents(events, [], {
      // 同 startSeq=1，但 endSeq/summary/summaryMessageId 全不一致 ⇒ 冲突
      compactionRanges: [
        {
          startSeq: 1,
          endSeq: 2,
          summary: '缓存摘要',
          summaryMessageId: 'sum-cache',
        },
      ],
    });

    // 事件胜：[1,3] 生效（m3 也被压缩掉），summaryMessageId/摘要取事件
    expect(messages.map((m) => m.id)).toEqual(['sum-evt']);
    expect(messages.find((m) => m.id === 'sum-evt')?.content).toBe('事件摘要');
    expect(messages.some((m) => m.id === 'sum-cache')).toBe(false);

    // 冲突有据可查（warning），不静默改判
    const warned = warnSpy.mock.calls.some((c) =>
      String(c[0]).includes('压缩区间缓存与事件冲突，以事件为准')
    );
    expect(warned).toBe(true);
    warnSpy.mockRestore();
  });
});

describe('deriveSessionStats', () => {
  it('context/compaction 的 sourceEventSeqs 取自信封级字段（非 data）', () => {
    const events: LiriEvent[] = [
      {
        type: 'context/compaction',
        schemaVersion: 1,
        seq: 10,
        time: 1700000010000,
        sessionId: 's1',
        // 信封级溯源引用（events.ts 约定），不在 data 内
        sourceEventSeqs: [1, 2, 3],
        data: {
          phase: 'done',
          compactedRange: { startSeq: 1, endSeq: 3 },
          summary: '摘要',
        } as never,
      },
    ];
    const stats = deriveSessionStats(events);
    expect(stats.compactionCount).toBe(1);
    expect(stats.compactedSourceEventCount).toBe(3);
  });
});
