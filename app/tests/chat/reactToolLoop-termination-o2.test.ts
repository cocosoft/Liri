/**
 * 二期 O2-1（2026-09-24「会话暴露问题分析与优化方案」§五）：
 *  ① `error` 大杂烩细分 —— 5 个产出点各自专用相位，判别器/文案/metadata/目标层**同源可分辨**；
 *  ② "真·无进展"（no_progress / circuit_breaker）⇒ Goal 走 `turn_error`（**推进** no_progress_streak），
 *     其余细分成员走"只记录"；
 *  ③ 中止来源区分 —— `system_aborted`（断线 / 会话清理）≠ `aborted`（用户主动放弃）。
 *
 * 每个用例均为「修复前必失败」。
 */

import { describe, it, expect } from 'bun:test';
import { ReActToolLoop } from '../../src/chat/ReActToolLoop.js';
import type { ToolLoopContext } from '../../src/chat/ToolLoopRunner.js';
import {
  SYSTEM_ABORT_REASON,
  createSystemAbortReason,
} from '@modules/query/ReActLoop.js';
import type { ChatResponse, ChatMessage } from '@modules/ai';

function makeCtx(
  overrides: Partial<ToolLoopContext> & {
    llmSequence?: Array<() => ChatResponse>;
  } = {}
): { ctx: ToolLoopContext } {
  const seq = overrides.llmSequence ?? [
    () => ({ content: 'done', stop_reason: 'stop' }) as ChatResponse,
  ];
  let callNo = 0;
  const ctx = {
    session: { id: 'sess-o2', messages: [], metadata: {}, state: {} },
    options: {},
    abortSignal: new AbortController().signal,
    executeTool: async () => ({ result: 'ok', error: undefined }),
    pendingInteractions: new Map(),
    loopDetector: {
      detect: () => ({ stuck: false }),
      recordToolCallOutcome: () => {},
      recordTurn: () => {},
      reset: () => {},
    },
    messageService: {
      createToolResultMessage: (result: unknown) => ({
        id: 't',
        content: String(result),
      }),
      createAssistantMessage: (
        content: string,
        options?: { sessionId?: string; id?: string }
      ) => ({ id: options?.id ?? 'a-gen', content, role: 'assistant' }),
    },
    emitMessageProjection: () => Promise.resolve(),
    checkpointService: { saveCheckpointWithData: async () => undefined },
    streamingCheckpoint: { onToolCompleted: async () => undefined },
    activeClient: {
      streamMessage: async function* (
        _m: ChatMessage[],
        _o: Record<string, unknown>
      ): AsyncGenerator<string, ChatResponse> {
        const r = seq[Math.min(callNo++, seq.length - 1)]();
        if (r.content) yield r.content;
        return r;
      },
      sendMessage: async () =>
        seq[Math.min(callNo++, seq.length - 1)]() as ChatResponse,
      getProviderId: () => 'mock',
    },
    unifiedTracker: {
      resetStreamTokens: () => {},
      updateBaselineForRound: () => {},
    },
    recordChatResponseUsage: () => {},
    toolResultRegistry: {
      storeResult: () => {},
      getCurrentRound: () => 0,
      nextRound: () => 1,
    },
    toolRegistry: { getTool: () => undefined },
    toolDefinitions: [],
    buildToolRoundMessages: (m: Record<string, unknown>[]) => m,
    maxToolTurns: 3,
    estimateMessagesTokens: () => 0,
    ...overrides,
  } as unknown as ToolLoopContext;
  return { ctx };
}

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    apiMessages: [{ role: 'user', content: 'hi' }],
    currentToolCalls: [],
    assistantMessage: null,
    nonStreaming: true,
    ...overrides,
  } as never;
}

type LoopInternals = {
  state: { phase: string; lastError?: string; iteration: number };
  mapTerminationToGoalReason: (r: string) => string | null;
};

function internals(loop: ReActToolLoop): LoopInternals {
  return loop as unknown as LoopInternals;
}

async function drain(loop: ReActToolLoop): Promise<void> {
  for await (const _e of loop.run(makeInput())) {
    /* consume */
  }
}

function finalMeta(loop: ReActToolLoop): Record<string, unknown> {
  const msg = loop.getAssistantMessage() as unknown as {
    metadata?: Record<string, unknown>;
  };
  return msg.metadata ?? {};
}

/** `error` 细分后的 5 个相位 → 期望的终止原因（同名） */
const ERROR_FAMILY = [
  'reasoning_error',
  'no_progress',
  'exploration_fatigue',
  'circuit_breaker',
  'internal_error',
] as const;

describe('ReActToolLoop 终止语义（二期 O2-1）', () => {
  it('`error` 细分：5 个产出点的终止原因与 metadata.finishReason **两两不同**', () => {
    const seen = new Set<string>();
    for (const phase of ERROR_FAMILY) {
      const { ctx } = makeCtx();
      const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });
      const inst = internals(loop);
      inst.state.phase = phase;
      inst.state.lastError = `msg-${phase}`;

      // 修复前：只有 'error'（5 类无法分辨）⇒ 失败
      expect(loop.getTerminationReason()).toBe(phase);
      const meta = finalMeta(loop);
      expect(meta.finishReason).toBe(phase);
      seen.add(String(meta.finishReason));
      // 正文仍透传各产出点自己的 lastError（文案零回归）
      expect(String(loop.getAssistantMessage().content)).toContain(
        `msg-${phase}`
      );
    }
    // 修复前：seen.size === 1 ⇒ 失败
    expect(seen.size).toBe(ERROR_FAMILY.length);
  });

  it('`error` 细分：判别先于 max_turns（不被"恰好到上限"遮蔽）', () => {
    const { ctx } = makeCtx();
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 1 });
    const inst = internals(loop);
    inst.state.phase = 'no_progress';
    inst.state.iteration = 1; // ≥ maxIterations(1)

    // 修复前：'error'（细分值缺失）⇒ 失败
    expect(loop.getTerminationReason()).toBe('no_progress');
  });

  it('目标层映射：真·无进展 ⇒ turn_error（推进计数），其余 ⇒ 只记录', () => {
    const { ctx } = makeCtx();
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });
    const map = internals(loop).mapTerminationToGoalReason;

    // 修复前：'no_progress'/'circuit_breaker' 不在判别器值域（穷尽断言抛错）⇒ 失败
    expect(map('no_progress')).toBe('turn_error');
    expect(map('circuit_breaker')).toBe('turn_error');
    expect(map('reasoning_error')).toBe('turn_interrupted');
    expect(map('exploration_fatigue')).toBe('turn_interrupted');
    expect(map('internal_error')).toBe('turn_interrupted');
    // 既有语义不变
    expect(map('loop_detected')).toBe('turn_error');
    expect(map('timeout')).toBe('turn_timeout');
    expect(map('aborted')).toBe('user_aborted');
  });

  it('中止来源：系统中止（带标记）⇒ system_aborted，且文案不谎称"按你的请求停止"', () => {
    const ac = new AbortController();
    const { ctx } = makeCtx({ abortSignal: ac.signal });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });

    // 模拟 ChatManager.abortSessionStream（req.on('close')）与 SessionLifecycleManager 的清理性中止
    ac.abort(SYSTEM_ABORT_REASON);

    // 修复前：'aborted'（一律记成用户主动放弃）⇒ 失败
    expect(loop.getTerminationReason()).toBe('system_aborted');
    const content = String(loop.getAssistantMessage().content);
    expect(content).toContain('本轮生成已中止');
    expect(content).not.toContain('已按你的请求停止');
    expect(finalMeta(loop).finishReason).toBe('system_aborted');
  });

  it('中止来源：**Error 形态**系统标记（② 加固）⇒ 仍为 system_aborted', () => {
    const ac = new AbortController();
    const { ctx } = makeCtx({ abortSignal: ac.signal });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });

    // ② 加固后两处写入点（ChatManager / SessionLifecycleManager）改传 Error 形态（带真实栈）
    // ⇒ 判定已收敛到 `isSystemAbortReason()`，结果必须仍是 system（否则 Goal 会错落 user_aborted）
    ac.abort(createSystemAbortReason());

    expect(loop.getTerminationReason()).toBe('system_aborted');
    expect(finalMeta(loop).finishReason).toBe('system_aborted');
  });

  it('中止来源：**用户** AbortError（非系统标记）⇒ 仍为 aborted（狭义判据不得越界）', () => {
    const ac = new AbortController();
    const { ctx } = makeCtx({ abortSignal: ac.signal });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });

    // 用户停止常为 DOMException AbortError：**广义**判据（预期中断）命中，但**狭义**判据必须不命中
    ac.abort(new DOMException('user stopped', 'AbortError'));

    expect(loop.getTerminationReason()).toBe('aborted');
  });

  it('中止来源：用户主动 stop / 无标记的外部中止 ⇒ aborted（既有语义不变）', () => {
    // 用户主动停止（loop.abort()）
    const { ctx: ctx1 } = makeCtx();
    const loop1 = new ReActToolLoop(ctx1, makeInput(), { maxIterations: 5 });
    loop1.abort();
    expect(loop1.getTerminationReason()).toBe('aborted');
    expect(String(loop1.getAssistantMessage().content)).toContain(
      '已按你的请求停止'
    );

    // 外部信号中止但**未带**系统标记 ⇒ 仍按用户语义（零回归）
    const ac = new AbortController();
    const { ctx: ctx2 } = makeCtx({ abortSignal: ac.signal });
    const loop2 = new ReActToolLoop(ctx2, makeInput(), { maxIterations: 5 });
    ac.abort();
    expect(loop2.getTerminationReason()).toBe('aborted');
  });

  it('O2-2：`compaction_stalled` 的落盘被登记进 _terminalSettle ⇒ flush 能 await 到它', async () => {
    const { ctx } = makeCtx({
      // 截断（max_tokens）+ 无正文 ⇒ kind='truncated'
      llmSequence: [
        () => ({ content: '', stop_reason: 'max_tokens' }) as ChatResponse,
      ],
    });
    // maxIterations 取大值：避免触发"接近上限"的强制收尾（那会先短路本路径）
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 20 });
    (
      loop as unknown as { isCompactionStalled: () => boolean }
    ).isCompactionStalled = () => true;

    const calls: string[] = [];
    let finished = false;
    (
      loop as unknown as {
        settleGoalForTurnNow: (reason: string) => Promise<void>;
      }
    ).settleGoalForTurnNow = async (reason: string) => {
      calls.push(reason);
      await new Promise((r) => setTimeout(r, 50));
      finished = true;
    };

    await drain(loop);
    expect(loop.getTerminationReason()).toBe('compaction_failed');
    expect(calls).toEqual(['compaction_stalled']);
    // 修复前：`void this.settleGoalForTurnNow(...)` 显式 detach 且未登记
    // ⇒ _terminalSettle 只含"无 goalReason"的空 IIFE ⇒ 此处仍是 false（失败）
    expect(finished).toBe(false);
    await loop.flushTerminalSettlement();
    expect(finished).toBe(true);
  });

  it('2026-12-11：run 级复位清掉 loopDetected / 压缩计数 / todo 队列 / 总结（防零轮收尾）', () => {
    const { ctx } = makeCtx();
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });
    const inst = loop as unknown as {
      loopState: {
        loopDetected: unknown;
        pendingTodos: unknown[];
        consecutiveCompactNoEffect: number;
        lastCompactRatio?: number;
        hasExternalFetchActivity?: boolean;
        maxIterationsSummary?: string;
        toolTurnCount: number;
        llmCallCount: number;
        completedToolNames: string[];
        totalCompletedToolCount: number;
        completedToolCallIds: string[];
        noEffectNoticeEmitted?: boolean;
        lastPeriodicCheckpointTurn?: number;
      };
      state: { iteration: number; phase: string; lastError?: string };
      // L2（2026-12-12）：run 级标记收进 `flags` 对象（原先散落为类字段）
      flags: {
        convergeSteeringPrompted: boolean;
        midtermConclusionPrompted: boolean;
        lastLayerCompactAt: number;
      };
      toolResultPostProcess: {
        writtenFiles: Array<{ path: string; contentHead: string }>;
        fileWriteLoopPrompted: boolean;
        readReExploreCounts: Map<string, number>;
        readReExploreLastSteerAt: Map<string, number>;
        readReExploreArtifactBaseline: Map<string, number>;
        readReExploreSteerCount: number;
      };
      streamingLlm: {
        _activeToolRoundMessageId: string;
        _lastRoundChunkStats: { text: number; thinking: number };
        _llmRecovery: {
          _maxOutputDoubled: boolean;
          _compactAttempted: boolean;
        };
      };
      resetRunState(): void;
    };
    inst.loopState.loopDetected = { detector: 'x', message: 'y' };
    inst.loopState.pendingTodos = [{ title: 'stale' }];
    inst.loopState.consecutiveCompactNoEffect = 3;
    inst.loopState.lastCompactRatio = 0.95;
    inst.loopState.hasExternalFetchActivity = true;
    inst.loopState.maxIterationsSummary = 'OLD-SUMMARY';
    // 2026-12-11（第二批）：run 级读数同样不得跨 run 残留
    inst.loopState.toolTurnCount = 17;
    inst.loopState.llmCallCount = 23;
    inst.loopState.completedToolNames = ['file_read'];
    inst.loopState.totalCompletedToolCount = 42;
    inst.loopState.completedToolCallIds = ['call-stale'];
    inst.loopState.noEffectNoticeEmitted = true;
    inst.loopState.lastPeriodicCheckpointTurn = 15;
    // C5（2026-12-11 核实）：基类 `state` 是**另一套** run 级状态（`ReActLoop.resetRunState`
    // 归零 iteration/phase/lastError），只能经 `super.resetRunState()` 清 —— 若覆写方漏调
    // super，复用实例会从上次轮次起步（`iteration >= maxIterations` 立即成立 ⇒ 零轮收尾）。
    inst.state.iteration = 9;
    inst.state.phase = 'no_progress';
    inst.state.lastError = '上一段残留';
    inst.flags.convergeSteeringPrompted = true;
    inst.flags.midtermConclusionPrompted = true;
    inst.flags.lastLayerCompactAt = Date.now();
    // 2026-12-11（第三批）：子模块的 run 级台账 / 单次守卫
    inst.toolResultPostProcess.writtenFiles.push({
      path: 'old.html',
      contentHead: '<html>',
    });
    inst.toolResultPostProcess.fileWriteLoopPrompted = true;
    inst.toolResultPostProcess.readReExploreCounts.set('file_read:a.ts', 6);
    inst.toolResultPostProcess.readReExploreLastSteerAt.set(
      'file_read:a.ts',
      5
    );
    inst.toolResultPostProcess.readReExploreArtifactBaseline.set(
      'file_read:a.ts',
      2
    );
    inst.toolResultPostProcess.readReExploreSteerCount = 2;
    inst.streamingLlm._activeToolRoundMessageId = 'msg-old';
    inst.streamingLlm._lastRoundChunkStats = { text: 9, thinking: 3 };
    inst.streamingLlm._llmRecovery._maxOutputDoubled = true;
    inst.streamingLlm._llmRecovery._compactAttempted = true;

    inst.resetRunState();

    // 第一套（基类，`super.resetRunState()`）：残留 ⇒ 复用实例零轮收尾 + 归因沿用上一段
    expect(inst.state.iteration).toBe(0);
    expect(inst.state.phase).toBe('reasoning');
    expect(inst.state.lastError).toBeUndefined();
    // 第二套（`resetRunLevelReadings`）：残留 `loopDetected` 会让 `reason()` 首轮直接返回空 ⇒ 零轮收尾（日志还显示轮次耗尽）
    expect(inst.loopState.loopDetected).toBeNull();
    expect(inst.loopState.pendingTodos).toEqual([]);
    expect(inst.loopState.consecutiveCompactNoEffect).toBe(0);
    expect(inst.loopState.lastCompactRatio).toBeUndefined();
    expect(inst.loopState.hasExternalFetchActivity).toBeUndefined();
    expect(inst.loopState.maxIterationsSummary).toBeUndefined();
    // 残留 `toolTurnCount` ⇒ ① 新任务的 `toolTurnCount === 0` 清理判据失效；
    // ② 与预算基线相加把"任务累计消耗"多算上一段。
    expect(inst.loopState.toolTurnCount).toBe(0);
    expect(inst.loopState.llmCallCount).toBe(0);
    expect(inst.loopState.completedToolNames).toEqual([]);
    expect(inst.loopState.totalCompletedToolCount).toBe(0);
    expect(inst.loopState.completedToolCallIds).toEqual([]);
    expect(inst.loopState.noEffectNoticeEmitted).toBe(false);
    expect(inst.loopState.lastPeriodicCheckpointTurn).toBeUndefined();
    // 残留 ⇒ 新一段永不获得软提示（直接硬收尾），旧草稿的节流时间戳还会压住压缩
    expect(inst.flags.convergeSteeringPrompted).toBe(false);
    expect(inst.flags.midtermConclusionPrompted).toBe(false);
    expect(inst.flags.lastLayerCompactAt).toBe(0);
    // 残留 ⇒ 新一段**首轮**读到上一段已累计 ≥5 次的文件即被判"反复读取"并强制收敛
    expect(inst.toolResultPostProcess.writtenFiles).toEqual([]);
    expect(inst.toolResultPostProcess.fileWriteLoopPrompted).toBe(false);
    expect(inst.toolResultPostProcess.readReExploreCounts.size).toBe(0);
    expect(inst.toolResultPostProcess.readReExploreLastSteerAt.size).toBe(0);
    expect(inst.toolResultPostProcess.readReExploreArtifactBaseline.size).toBe(
      0
    );
    expect(inst.toolResultPostProcess.readReExploreSteerCount).toBe(0);
    // 残留 ⇒ "压缩已尝试 / max_output 已翻倍"的单次守卫让可恢复错误直接上抛
    expect(inst.streamingLlm._activeToolRoundMessageId).toBe('');
    expect(inst.streamingLlm._lastRoundChunkStats).toEqual({
      text: 0,
      thinking: 0,
    });
    expect(inst.streamingLlm._llmRecovery._maxOutputDoubled).toBe(false);
    expect(inst.streamingLlm._llmRecovery._compactAttempted).toBe(false);
  });

  it('2026-12-11：run 级复位清掉 abortSource —— 上一段系统中止不得污染下一次用户停止', () => {
    const { ctx } = makeCtx();
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });
    const inst = loop as unknown as {
      state: { abortSource?: 'user' | 'system' };
      resetRunState(): void;
    };
    inst.state.abortSource = 'system';

    inst.resetRunState();
    expect(inst.state.abortSource).toBeUndefined();

    // 用户主动停止（`abort()` 不写来源标记 ⇒ 缺省必须是 user）
    loop.abort();
    expect(loop.getTerminationReason()).toBe('aborted');
  });

  it('2026-12-11：构造期外部信号已中止 ⇒ 复位**不**抹掉 system 归因', () => {
    const ac = new AbortController();
    ac.abort(SYSTEM_ABORT_REASON);
    const { ctx } = makeCtx({ abortSignal: ac.signal });
    const loop = new ReActToolLoop(ctx, makeInput(), { maxIterations: 5 });
    const inst = loop as unknown as { resetRunState(): void };

    expect(loop.getTerminationReason()).toBe('system_aborted');
    inst.resetRunState();
    expect(loop.getTerminationReason()).toBe('system_aborted');
  });
});
