// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P3-2 复杂度外移（`streamFinalize.finalize` 70）**特征化**回归：
 *
 * 锁住两段被原样外移的判定表，避免「外移即改语义」：
 *   ① 裸会话升级判定（`bareSessionEscalation.applyBareSessionEscalation`）—— 轮次闸 / 强产出意图 /
 *      能力直通 / 兜底与预算否决 / demand 会话 / Code Mode 六个否决位的组合结果；
 *   ② 工具活动轮次的 `turn/end` 补写（`_writeTurnEnd`）—— 写入条件与 `finishReason` 取值。
 *
 * 判定表直接来自 [S6/P0-1/BUG-A/N-13/B2] 的历史注释，**不新造规则**。
 */
import { describe, expect, it } from 'bun:test';

import { ChatStreamFinalize } from '../../src/chat/manager/streamFinalize.js';
import type { StreamFinalizeDeps } from '../../src/chat/manager/streamFinalize.js';
import {
  resolveFinishMachineReason,
  resolveStreamTurnFinishReason,
} from '../../src/chat/manager/streamFinalize.js';
import { applyBareSessionEscalation } from '../../src/chat/manager/bareSessionEscalation.js';
import { TRANSIENT_AWAITING_APPROVAL } from '../../src/chat/services/ToolExecutionService.js';
import { YIELD_FINISH_REASON } from '@modules/session/yield';
import { getSessionSuspensionRegistry } from '../../src/chat/services/SessionSuspensionRegistry.js';
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';

const STRONG_FIRST = '帮我开发超级玛丽第一关';
const EXEC_LAST = '请实现第二关的代码';

const makeSession = (
  userContents: string[],
  metadata: Record<string, unknown> = {},
  id = 'sess-decision-table'
): ChatSession =>
  ({
    id,
    metadata,
    messages: userContents.map((content, i) => ({
      id: `u${i + 1}`,
      role: 'user',
      content,
    })),
  }) as unknown as ChatSession;

const makeAssistant = (content: string): Message =>
  ({
    id: 'a1',
    role: 'assistant',
    content,
    createdAt: new Date(),
    updatedAt: new Date(),
  }) as unknown as Message;

interface Capture {
  escalation?: { assistantContent: string; lastUserContent: string };
  events: Array<{ type: string; data?: Record<string, unknown> }>;
  machineReasons: string[];
}

function makeDeps(
  capture: Capture,
  overrides: Partial<StreamFinalizeDeps> = {}
): StreamFinalizeDeps {
  return {
    emitMessageProjection: async () => {},
    getStreamMaxTurn: async () => 0,
    getToolRound: () => 0,
    hasTurnEnded: () => false,
    appendStreamEvent: async (_sessionId: string, event: unknown) => {
      capture.events.push(
        event as { type: string; data?: Record<string, unknown> }
      );
      return {};
    },
    endStreamSession: () => {},
    finishSessionMachine: (_id: string, reason: string) => {
      capture.machineReasons.push(`finish:${reason}`);
    },
    pauseSessionMachine: (_id: string, reason: string) => {
      capture.machineReasons.push(`pause:${reason}`);
    },
    syncStateForMessage: () => {},
    sessionAbortControllers: new Map(),
    sessionExecutionIds: new Map(),
    persistTurnSummary: () => {},
    accumulateSessionMemory: () => {},
    recentUserText: () => '',
    shouldUseCodeMode: () => false,
    escalateToPdcaViaBareSession: async (params: {
      assistantContent: string;
      lastUserContent: string;
    }) => {
      capture.escalation = {
        assistantContent: params.assistantContent,
        lastUserContent: params.lastUserContent,
      };
    },
    autoCreateProject: async () => null,
    maybeLaunchPdca: () => {},
    isTelemetryEnabled: () => false,
    summarizeSession: () => {},
    flushPendingPersists: async () => {},
    // P2-4①（2026-11-28）：回合收尾折叠投影（桩：本文件不关心投影落盘）
    // P2-6：渠道绑定落盘桩（需要断言的用例经 overrides 捕获）
    persistSessionMetadata: async () => {},
    incToolRound: () => {},
    ...overrides,
  } as unknown as StreamFinalizeDeps;
}

const spanStub = {
  setStatus: () => {},
  end: () => {},
  setAttribute: () => {},
  setAttributes: () => {},
  addEvent: () => {},
  recordException: () => {},
  updateName: () => {},
  isRecording: () => false,
  spanContext: () => ({ traceId: '', spanId: '', traceFlags: 0 }),
} as never;

async function runFinalize(args: {
  session: ChatSession;
  assistant: Message;
  deps: StreamFinalizeDeps;
  terminationReason?: string;
  finalResponse?: unknown;
  turnNo?: number;
}): Promise<void> {
  const finalize = new ChatStreamFinalize(args.deps);
  const content =
    typeof args.assistant.content === 'string' ? args.assistant.content : '';
  await finalize.finalize(
    args.session,
    content,
    content,
    args.assistant,
    (args.finalResponse ?? null) as never,
    new AbortController(),
    spanStub,
    undefined,
    args.terminationReason,
    args.turnNo
  );
}

async function decide(args: {
  userContents: string[];
  assistantContent?: string;
  metadata?: Record<string, unknown>;
  shouldUseCodeMode?: (text: string) => boolean;
  recentUserText?: string;
  sessionId?: string;
  terminationReason?: string;
}): Promise<Capture> {
  const capture: Capture = { events: [], machineReasons: [] };
  const session = makeSession(
    args.userContents,
    args.metadata ?? {},
    args.sessionId ?? `sess-${Math.random().toString(36).slice(2)}`
  );
  const assistant = makeAssistant(args.assistantContent ?? '第一关已完成');
  await runFinalize({
    session,
    assistant,
    deps: makeDeps(capture, {
      recentUserText: () => args.recentUserText ?? '',
      ...(args.shouldUseCodeMode
        ? { shouldUseCodeMode: args.shouldUseCodeMode }
        : {}),
    }),
    terminationReason: args.terminationReason,
  });
  return capture;
}

describe('出口助手消息终态投影（P0-1 空回复修复）', () => {
  it('助手消息已由工具轮早落盘（同 id 在 session.messages）仍投递终态投影', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const session = makeSession(['分析一下最新改动']);
    const early = {
      ...makeAssistant(''),
      id: 'a1',
    } as Message;
    session.messages.push(early);
    const finalAssistant = { ...early, content: '最终分析答案' } as Message;
    const projections: Array<{ type: string; message?: Message }> = [];
    const deps = makeDeps(capture, {
      emitMessageProjection: async (event) => {
        projections.push(
          event as unknown as { type: string; message?: Message }
        );
      },
    });

    await runFinalize({ session, assistant: finalAssistant, deps });

    const append = projections.find((p) => p.type === 'message/append');
    expect(append?.message?.content).toBe('最终分析答案');
  });
});

describe('裸会话升级判定（外移自 finalize）', () => {
  it('第 2+ 轮 + 执行意图 ⇒ 升级，描述为用户任务原句', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, EXEC_LAST],
      recentUserText: EXEC_LAST,
    });
    expect(capture.escalation).toBeDefined();
    expect(capture.escalation?.lastUserContent).toBe(EXEC_LAST);
    expect(capture.escalation?.assistantContent).toBe('第一关已完成');
  });

  it('首轮 + 强产出意图 ⇒ 放行（轮次闸豁免）', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST],
      recentUserText: STRONG_FIRST,
    });
    expect(capture.escalation).toBeDefined();
  });

  it('首轮 + 弱意图 ⇒ 不升级（需 2+ 轮）', async () => {
    const capture = await decide({
      userContents: ['请检查一下日志'],
      recentUserText: '请检查一下日志',
    });
    expect(capture.escalation).toBeUndefined();
  });

  it('能力直通（读文件）⇒ 不升级', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, '帮我读一下 package.json'],
      recentUserText: '帮我读一下 package.json',
    });
    expect(capture.escalation).toBeUndefined();
  });

  it('Code Mode 命中 ⇒ 不升级', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, EXEC_LAST],
      recentUserText: EXEC_LAST,
      shouldUseCodeMode: () => true,
    });
    expect(capture.escalation).toBeUndefined();
  });

  // 2026-12-06（真机 session_mxbt7dyl9a56812e89）：纯咨询/讨论轮不得启动编排。
  it('纯咨询/问句 ⇒ 不升级（即使含"测试"等执行词）', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, '这个测试为什么失败？'],
      recentUserText: '这个测试为什么失败？',
    });
    expect(capture.escalation).toBeUndefined();
  });

  it('问句形态的显式执行请求 ⇒ 仍升级', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, '能不能帮我写一个脚本？'],
      recentUserText: '能不能帮我写一个脚本？',
    });
    expect(capture.escalation).toBeDefined();
  });

  // 2026-11-18 真机 `session_mwkthat73b80a6724f`：等待审批收尾时正文被追加系统提示语
  // （`⏸ 有工具调用正在等待你的审批…`）⇒ 旧闸门因"正文非空"放行，用该提示语当任务描述
  // 建出无关项目 + 阶段链 PDCA。此处锁住结构化否决位。
  it('本轮因等待审批收尾 ⇒ 不升级（即便正文是提示语、轮次闸也满足）', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, EXEC_LAST],
      recentUserText: EXEC_LAST,
      assistantContent:
        '\n\n⏸ 有工具调用正在等待你的审批：请在下方审批卡片（或收件箱）中处理后继续；批准后会自动接着执行，无需重发消息。',
      terminationReason: TRANSIENT_AWAITING_APPROVAL,
    });
    expect(capture.escalation).toBeUndefined();
  });

  it('普通收尾（terminationReason 非等待审批）⇒ 仍升级（否决位不扩大）', async () => {
    const capture = await decide({
      userContents: [STRONG_FIRST, EXEC_LAST],
      recentUserText: EXEC_LAST,
      terminationReason: 'completed',
    });
    expect(capture.escalation).toBeDefined();
  });

  it('demand 会话首轮即升级（不看轮次闸）', async () => {
    const capture = await decide({
      userContents: ['做一个记账应用'],
      recentUserText: '做一个记账应用',
      metadata: { autonomy: 'demand' },
    });
    expect(capture.escalation).toBeDefined();
  });

  it('有上下文（projectId）⇒ 本段整体不参与', async () => {
    const escalated: unknown[] = [];
    const handled = await applyBareSessionEscalation({
      session: makeSession([STRONG_FIRST, EXEC_LAST]),
      contextId: 'proj-1',
      assistantMessage: makeAssistant('第一关已完成'),
      lastUserContent: EXEC_LAST,
      userTexts: {
        count: 2,
        firstContent: STRONG_FIRST,
        lastSingleContent: EXEC_LAST,
      },
      emptyOutputFallback: false,
      outputBudgetExhausted: false,
      awaitingApprovalStop: false,
      capabilityDirect: false,
      demandMode: false,
      shouldUseCodeMode: () => false,
      escalate: async (params) => {
        escalated.push(params);
      },
    });
    expect(handled).toBe(false);
    expect(escalated).toHaveLength(0);
  });

  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：分流判定只读本轮消息。
  // lastUserContent 聚合最近 3 条（被 979 字提示词污染），routingUserContent 才是本轮收尾句。
  it('routingUserContent 是收尾短句（lastUserContent 为长聚合）⇒ 不升级', async () => {
    const escalated: unknown[] = [];
    const longAggregate = `${'很长的生图提示词与约束'.repeat(40)}\n可以了，仅仅是测试验证。`;
    const handled = await applyBareSessionEscalation({
      session: makeSession([STRONG_FIRST, '可以了，仅仅是测试验证。']),
      contextId: undefined,
      assistantMessage: makeAssistant('收到，那就到这儿。'),
      lastUserContent: longAggregate,
      routingUserContent: '可以了，仅仅是测试验证。',
      userTexts: {
        count: 2,
        firstContent: STRONG_FIRST,
        lastSingleContent: '可以了，仅仅是测试验证。',
      },
      emptyOutputFallback: false,
      outputBudgetExhausted: false,
      awaitingApprovalStop: false,
      capabilityDirect: false,
      demandMode: false,
      shouldUseCodeMode: () => false,
      escalate: async (params) => {
        escalated.push(params);
      },
    });
    expect(handled).toBe(true);
    expect(escalated).toHaveLength(0);
  });
});

describe('resolveStreamTurnFinishReason 判定表（流式 turn/end 的单一判定点）', () => {
  it('优先级：yielded > 中止 > 失败 > 工具活动 > 正常完成', () => {
    // 让出轮次即便同轮带中止原因，也以 yielded 收尾（子代理结算后续跑）
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: true,
        terminationReason: 'aborted',
        hasFinalToolCalls: true,
      })
    ).toBe('yielded');
    // 中止优先于「最终响应仍带工具调用」——中断时工具活动的存在不构成正常工具轮
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: false,
        terminationReason: 'aborted',
        hasFinalToolCalls: true,
      })
    ).toBe('canceled');
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: false,
        terminationReason: 'system_aborted',
        hasFinalToolCalls: false,
      })
    ).toBe('canceled');
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: false,
        terminationReason: 'internal_error',
        hasFinalToolCalls: true,
      })
    ).toBe('error');
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: false,
        terminationReason: 'completed',
        hasFinalToolCalls: true,
      })
    ).toBe('tool_use');
    expect(
      resolveStreamTurnFinishReason({
        yieldPending: false,
        terminationReason: undefined,
        hasFinalToolCalls: false,
      })
    ).toBe('stop');
  });
});

describe('工具活动轮次的 turn/end 补写（外移自 finalize）', () => {
  it('本轮有工具活动且未写过 end ⇒ 写一条 turn/end（最终响应无 tool_calls ⇒ finishReason=stop）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已完成'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-1'),
      assistant,
      deps: makeDeps(capture, { getStreamMaxTurn: async () => 3 }),
    });
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd).toBeDefined();
    expect(turnEnd?.data?.turn).toBe(3);
    // 2026-08-24 修复的正是这一格：工具活动轮次即便最终响应无 tool_calls 也必须闭合 turn
    expect(turnEnd?.data?.finishReason).toBe('stop');
  });

  it('并发接管已开更大 turn ⇒ 流式收尾只闭合本流实际分配的 turn', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已完成'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-own'),
      assistant,
      deps: makeDeps(capture, { getStreamMaxTurn: async () => 5 }),
      turnNo: 4,
    });
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd).toBeDefined();
    expect(turnEnd?.data?.turn).toBe(4);
  });

  it('本流 turn 已被自动接管闭合 ⇒ 即使最新 turn 更大也不再重复写 turn/end', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已完成'),
      blocks: [{ type: 'tool_result' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-closed-by-takeover'),
      assistant,
      deps: makeDeps(capture, {
        getStreamMaxTurn: async () => 5,
        hasTurnEnded: (_sid, turn) => turn === 4,
      }),
      turnNo: 4,
    });
    expect(capture.events.some((e) => e.type === 'turn/end')).toBe(false);
  });

  it('最终响应带 tool_calls ⇒ finishReason=tool_use', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-5'),
      assistant: makeAssistant('已完成'),
      deps: makeDeps(capture),
      finalResponse: { tool_calls: [{ id: 't1' }] },
    });
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd?.data?.finishReason).toBe('tool_use');
  });

  it('该 turn 已有 end ⇒ 不重复写（单写者幂等）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已完成'),
      blocks: [{ type: 'tool_result' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-2'),
      assistant,
      deps: makeDeps(capture, { hasTurnEnded: () => true }),
    });
    expect(capture.events.some((e) => e.type === 'turn/end')).toBe(false);
  });

  it('无工具活动 ⇒ 不写 turn/end', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-3'),
      assistant: makeAssistant('已完成'),
      deps: makeDeps(capture),
    });
    expect(capture.events.some((e) => e.type === 'turn/end')).toBe(false);
  });

  // 2026-12-11（口径统一）：中止轮的 `finishReason` 必须是 `canceled` ——
  // 与非流式 `resolveTurnFinishReason` 同口径，客户端 `isInterruptedFinish` 才认得出中止。
  it('用户中止 ⇒ finishReason=canceled（中止优先于「仍带工具调用」）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已中断'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-aborted'),
      assistant,
      deps: makeDeps(capture, { getStreamMaxTurn: async () => 4 }),
      finalResponse: { tool_calls: [{ id: 't1' }] },
      terminationReason: 'aborted',
    });
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd?.data?.finishReason).toBe('canceled');
    expect(turnEnd?.data?.terminationReason).toBe('aborted');
  });

  it('系统中止同样落 canceled（facet 判据，不靠 stopReason 字面量）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('已中断'),
      blocks: [{ type: 'tool_result' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-sys-aborted'),
      assistant,
      deps: makeDeps(capture),
      terminationReason: 'system_aborted',
    });
    expect(
      capture.events.find((e) => e.type === 'turn/end')?.data?.finishReason
    ).toBe('canceled');
  });

  it('失败终止仍落 error（既有口径不回归）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('出错'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-failed'),
      assistant,
      deps: makeDeps(capture),
      finalResponse: { tool_calls: [{ id: 't1' }] },
      terminationReason: 'internal_error',
    });
    expect(
      capture.events.find((e) => e.type === 'turn/end')?.data?.finishReason
    ).toBe('error');
  });

  it('等待审批终止 ⇒ 状态机落 requires_action（pause），不落 idle', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-4'),
      assistant: makeAssistant('请批准'),
      deps: makeDeps(capture),
      terminationReason: TRANSIENT_AWAITING_APPROVAL,
    });
    expect(capture.machineReasons).toContain('pause:等待审批');
    expect(capture.machineReasons.some((r) => r.startsWith('finish:'))).toBe(
      false
    );
  });

  it('2026-12-11：`yielded` 让出 turn ⇒ 仍回 idle，但理由如实（不再写「本轮完成」）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-yield'),
      assistant: makeAssistant('已交给子代理'),
      deps: makeDeps(capture),
      terminationReason: YIELD_FINISH_REASON,
    });
    // 目标态仍为 idle（子代理结算后自动续跑，不需要用户操作）
    expect(capture.machineReasons).toContain(
      'finish:本轮让出（等待子代理结算）'
    );
    expect(capture.machineReasons).not.toContain('finish:本轮完成');
    expect(capture.machineReasons.some((r) => r.startsWith('pause:'))).toBe(
      false
    );
  });

  it('L5：等待审批 + 快照存在 ⇒ **不写 turn/end**，落 session/suspension(suspended) 并带快照字段', async () => {
    process.env['FEATURE_APPROVAL_CALL_SUSPEND'] = 'true';
    const registry = getSessionSuspensionRegistry();
    registry.clearAll();
    const sessionId = 'sess-turn-end-suspend-1';
    registry.recordSuspendSeq(sessionId, 42);
    registry.save({
      sessionId,
      suspendedAtCallSeq: 42,
      pendingCallIds: ['call_a'],
      apiMessages: [{ role: 'user', content: 'hi' }] as never,
      apiMessagesHash: 'h-42',
      toolTurnCount: 1,
      createdAt: Date.now(),
    });
    try {
      const capture: Capture = { events: [], machineReasons: [] };
      const assistant = {
        ...makeAssistant('请批准'),
        blocks: [{ type: 'tool_call' }],
      } as unknown as Message;
      await runFinalize({
        session: makeSession([STRONG_FIRST], {}, sessionId),
        assistant,
        deps: makeDeps(capture),
        terminationReason: TRANSIENT_AWAITING_APPROVAL,
      });

      // L5（2026-12-12）：回合跨挂起保持未闭合（批准后续跑在同一 turn 内继续）
      expect(capture.events.some((e) => e.type === 'turn/end')).toBe(false);
      const suspendedIdx = capture.events.findIndex(
        (e) =>
          e.type === 'session/suspension' && e.data?.['phase'] === 'suspended'
      );
      expect(suspendedIdx).toBeGreaterThanOrEqual(0);
      const suspended = capture.events[suspendedIdx];
      // 归属键：挂起在哪个 turn（回放据此把该轮判为"挂起中"）
      expect(suspended.data?.['turn']).toBe(1);
      // 刷新/回放同源：回合级终态随事件走（没有 turn/end 也能还原"等待审批"）
      expect(suspended.data?.['terminationReason']).toBe('awaiting_approval');
      expect(suspended.data?.['suspendedAtCallSeq']).toBe(42);
      expect(suspended.data?.['apiMessagesHash']).toBe('h-42');
      expect(suspended.data?.['messageCount']).toBe(1);
      expect(suspended.data?.['pendingCallCount']).toBe(1);
    } finally {
      registry.clearAll();
      delete process.env['FEATURE_APPROVAL_CALL_SUSPEND'];
    }
  });

  it('L5：开关关 + 仅记录挂起点 ⇒ 不写 turn/end，suspension(suspended) 仍带 suspendedAtCallSeq', async () => {
    const registry = getSessionSuspensionRegistry();
    registry.clearAll();
    const sessionId = 'sess-turn-end-suspend-2';
    registry.recordSuspendSeq(sessionId, 43);
    try {
      const capture: Capture = { events: [], machineReasons: [] };
      const assistant = {
        ...makeAssistant('请批准'),
        blocks: [{ type: 'tool_call' }],
      } as unknown as Message;
      await runFinalize({
        session: makeSession([STRONG_FIRST], {}, sessionId),
        assistant,
        deps: makeDeps(capture),
        terminationReason: TRANSIENT_AWAITING_APPROVAL,
      });

      expect(capture.events.some((e) => e.type === 'turn/end')).toBe(false);
      const suspended = capture.events.find(
        (e) => e.type === 'session/suspension'
      );
      expect(suspended?.data?.['phase']).toBe('suspended');
      expect(suspended?.data?.['suspendedAtCallSeq']).toBe(43);
      // 开关关 ⇒ 无快照 ⇒ 不落快照观测字段（零行为）
      expect(suspended?.data?.['apiMessagesHash']).toBeUndefined();
    } finally {
      registry.clearAll();
    }
  });
});

/**
 * P2-6（2026-11-28，台账 L16030①）：**渠道绑定要跨重启可恢复**。
 *
 * 缺口：`channelBinding` 由工具选择阶段写进会话内存 metadata，但只有**工具轮**会在收尾
 * await 落盘（`streamMessageToolLoop`）⇒ 纯问答轮来自渠道时绑定永不落盘，重启后 Inbox
 * 提交取不到 `channel_id`/`channel_session_id`/`trace_id`。
 * 口径：统一收尾点仅在**确有绑定**时补一次 persist（普通会话零额外 IO）。
 */
describe('P2-6：渠道绑定在回合收尾落盘', () => {
  it('会话带 channelBinding ⇒ 收尾 persistSessionMetadata 被调用', async () => {
    const persisted: string[] = [];
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession(
        ['你好'],
        {
          channelBinding: {
            channelId: 'qq',
            channelSessionId: 'ch_1',
            traceId: 'tr_1',
          },
        },
        'sess-binding'
      ),
      assistant: makeAssistant('你好'),
      deps: makeDeps(capture, {
        persistSessionMetadata: async (s: ChatSession) => {
          persisted.push(s.id);
        },
      }),
    });
    expect(persisted).toEqual(['sess-binding']);
  });

  it('普通会话（无绑定）⇒ 不额外落盘', async () => {
    const persisted: string[] = [];
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession(['你好'], {}, 'sess-plain'),
      assistant: makeAssistant('你好'),
      deps: makeDeps(capture, {
        persistSessionMetadata: async (s: ChatSession) => {
          persisted.push(s.id);
        },
      }),
    });
    expect(persisted).toEqual([]);
  });
});

/**
 * 2026-12-11（INV-EC-C2 / O2）：**收尾理由与 turn/end 的 finishReason 必须按结果语义分家**。
 *
 * 缺陷实证（改前）：工具循环抛异常时 `streamMessageToolLoop` 的 catch 吞掉异常且
 * `terminationReason` 恒为 `undefined` ⇒ `turn/end` 不带原因、`finishReason` 仍按"有工具调用"
 * 落 `tool_use`、会话状态机写「本轮完成」——用户已看到「工具执行环节出错」，审计却记成功。
 *
 * 口径：语义取 `facetForTerminationReason`（`loopFacets`，与 `loop_runs` 台账同表），
 * 不在这两处另造第二份"哪个原因算失败"的判定（CS01）。
 */
describe('收尾理由按结果语义分家（INV-EC-C2 / O2）', () => {
  it('resolveFinishMachineReason：五类语义各写各的理由（completed ⇒ 本轮完成）', () => {
    expect(resolveFinishMachineReason(undefined)).toBe('本轮完成');
    expect(resolveFinishMachineReason('completed')).toBe('本轮完成');
    expect(resolveFinishMachineReason('internal_error')).toBe(
      '本轮失败（internal_error）'
    );
    expect(resolveFinishMachineReason('aborted')).toBe('本轮中止（aborted）');
    expect(resolveFinishMachineReason('max_turns')).toBe(
      '本轮未完成（max_turns）'
    );
    expect(resolveFinishMachineReason('environment_blocked')).toBe(
      '本轮暂停（environment_blocked）'
    );
  });

  it('internal_error ⇒ 状态机记「本轮失败」+ turn/end 落 error（不再谎报完成）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('部分正文'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-failed-outcome'),
      assistant,
      deps: makeDeps(capture, { getStreamMaxTurn: async () => 2 }),
      terminationReason: 'internal_error',
    });

    expect(capture.machineReasons).toContain(
      'finish:本轮失败（internal_error）'
    );
    expect(capture.machineReasons).not.toContain('finish:本轮完成');
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd?.data?.['finishReason']).toBe('error');
    expect(turnEnd?.data?.['terminationReason']).toBe('internal_error');
  });

  it('max_turns（未完成）⇒ 理由如实，但不冒充失败（finishReason 仍按工具活动）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('先到这'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    await runFinalize({
      session: makeSession([STRONG_FIRST], {}, 'sess-incomplete-outcome'),
      assistant,
      deps: makeDeps(capture, { getStreamMaxTurn: async () => 4 }),
      terminationReason: 'max_turns',
    });

    expect(capture.machineReasons).toContain('finish:本轮未完成（max_turns）');
    const turnEnd = capture.events.find((e) => e.type === 'turn/end');
    expect(turnEnd?.data?.['finishReason']).toBe('stop');
  });

  it('纯文本正常轮（无终止原因）⇒ 仍写「本轮完成」（零回归）', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    await runFinalize({
      session: makeSession(['你好'], {}, 'sess-plain-outcome'),
      assistant: makeAssistant('你好'),
      deps: makeDeps(capture),
    });

    expect(capture.machineReasons).toContain('finish:本轮完成');
  });

  it('P1-9/I1：turn/end 写入返回 ok:false ⇒ finalize 抛错且仍完成资源/状态清理', async () => {
    const capture: Capture = { events: [], machineReasons: [] };
    const assistant = {
      ...makeAssistant('最终正文'),
      blocks: [{ type: 'tool_call' }],
    } as unknown as Message;
    const abortControllers = new Map<string, AbortController>();
    let streamSessionEnded = false;
    await expect(
      runFinalize({
        session: makeSession([STRONG_FIRST], {}, 'sess-turn-end-barrier'),
        assistant,
        deps: makeDeps(capture, {
          getStreamMaxTurn: async () => 2,
          appendStreamEvent: async () => ({
            ok: false,
            reason: 'SESSION_INVARIANT_VIOLATION',
            tailSeq: 0,
          }),
          sessionAbortControllers: abortControllers,
          endStreamSession: () => {
            streamSessionEnded = true;
          },
        }),
      })
    ).rejects.toThrow('关键会话事件写入失败');
    expect(streamSessionEnded).toBe(true);
    expect(capture.machineReasons.length).toBeGreaterThan(0);
  });
});
