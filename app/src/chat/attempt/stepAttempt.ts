// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * stepAttempt —— 「一次尝试 + 其重试」的**唯一 owner**（L3 阶段的 P3，2026-12-12）
 *
 * **来源**：`orchestrator/streamMessageAttempts.ts#runStreamAttempts` 的 `while (true)`
 * 尝试/重试循环整段（上下文溢出降级重试 / max_tokens 截断续写 / TTFB 与 chunk 间等待 /
 * chunk 泵 / 事件落盘 / 尝试收口）—— **逐字搬迁**，行为不变。
 *
 * **为什么搬**（`dev_docs/loop/循环体系简化与对标方案-20261211.md` §9.2 / §9.3）：
 * 「这次尝试怎么重试」属 **step 原语**，「是否再开一轮」属 `ReActLoop` 六步门禁。
 * 搬迁前该循环长在 turn 边界文件里 ⇒ 同一条链两个 owner（turn 持有循环、step 持有策略），
 * 读者只能靠读实现回答"重试决策归谁"。搬迁后：
 *
 * ```
 * turn 边界（streamMessageAttempts）  准备（策略） → yield* runStepAttempt() → 终态提交
 * step 原语（本文件）                 每轮：发流 → 帧泵 → 结果判定 → 重试决策 → 收口
 * ```
 *
 * **跨边界可变状态（如实）**：结果（`finalResponse` / `apiMessages` / `retryState` /
 * `streamErrorDetail` / `currentTurnNo` / `currentRequestId` / `streamStats` /
 * `accumulatedContent`）经返回值交付；**必须跨 `try/finally` 可见**的互斥锁 / 治理准入 /
 * 尝试收口追踪经 `ownership` 共享对象**原地**写入（客户端中止时生成器被 `.return()` 关闭，
 * 返回值不交付，而外层 `finally` 仍需释放与补写）。
 *
 * **尝试收口契约**（`INV-EC-O6`）：每条 `request/start` 必配一条 `request/end`，且
 * `outcome` 由**判定分支**直接给出（`planRetryStep` 的 `plan.outcome` / 降级判定 / 中止判定）
 * —— 本文件不写归因映射表（读端不按文案反推，CS02）。
 *
 * 日志 module 名仍为 `chat:streamFlow`（与拆分前一致）。
 */

import { STATUS_TYPE } from '@shared/types';
import { getLogger, getSessionTracing } from '@openliri/infra/monitoring';
import {
  handleError,
  isAbortReason,
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error';
import { configManager } from '@openliri/infra/config';
import { StreamingThinkScrubber } from '@openliri/service/streaming';
import { getOutputGuardRegistry } from '@openliri/infra/security';
import {
  createMaxOutputRetryState,
  type MaxOutputRetryState,
} from '@modules/ai';
import {
  createDegradationState,
  tryDegradeContext,
  getDegradationWarning,
  type DegradationResult,
  type DegradationState,
} from '@modules/ai';
import { resolveMaxContextTokens } from '../services/ChatHelper';
import { getStreamInterruptContent } from '../orchestrator/toolErrorMessages.js';
import { estimateMessagesTokensCooperative } from '@modules/ai';
import {
  applyErrorCalibration,
  createStreamLoopStats,
  beginStreamLoop,
  logFinalRawResponse,
} from '../orchestrator/preSendContextProtection.js';
// S4 片 B（2026-12-12）：截断 / 降级 / 收口的"判据 → 计划"外移（纯函数）
import {
  planRetryStep,
  type RetryNotice,
} from '../orchestrator/streamMessageRetryDecision.js';
import {
  awaitFirstChunkWithHeartbeat,
  awaitNextChunkWithHeartbeat,
} from '../orchestrator/chunkIdleWait.js';
import { createWatermarkReporter } from '../orchestrator/streamMessageWatermark.js';
import { startStreamTurn } from '../orchestrator/streamMessageTurnStart.js';
import {
  admissionSourceFromEntry,
  isBackgroundAdmissionSource,
} from '../services/sessionAdmission.js';
// P2-2（2026-09-23）：请求边界事件（request/start；requestId = 该事件的 seq）
// L3（2026-12-12）：请求**结局**事件（request/end；每条 start 必配一条，见 INV-EC-O6）
import { endRequest, startRequest } from '../services/requestBoundary.js';
import {
  REQUEST_END_OUTCOME,
  type RequestEndOutcome,
} from '@modules/session/types/eventPayloads';
// L3（2026-12-12）P1/P2：一次尝试的**策略契约** + **执行原语**（形状 → 发流 / 结果判定）
import type { AttemptPolicy } from './attemptPolicy.js';
import { buildAttemptResult, runAttemptOnce } from './attemptRunner.js';
// A5（2026-10-05）：跨会话资源治理准入点
import { getResourceGovernor } from '@modules/resourceGovernor';
import { DEFAULT_REQUEST_PRIORITY } from '@modules/types/requestPriority';
// B5-2㊸/㊹ 合一：THINKING_BATCH_* 的**消费点**已随 chunk 泵外移 `./streamMessageChunkPump`
import {
  createChunkPumpState,
  resetChunkPumpRound,
  consumeStreamFrame,
  finishChunkPump,
  flushThinkingEvents,
  type ChunkPumpIo,
} from '../orchestrator/streamMessageChunkPump.js';
import {
  buildDegradationWatermark,
  buildRequestTimingPayload,
} from '../orchestrator/streamMessageHelpers.js';
import type { ChatOrchestratorHost } from '../orchestrator/ChatOrchestratorHost.js';
import type { makeEventEmitter } from '../orchestrator/streamMessageEvents.js';
import type {
  ChatResponse,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ThinkingProviderChunk } from '@modules/ai';
import type { ToolAwareClient, ToolDefinition } from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';

const logger = getLogger('chat:streamFlow');

type PreparedStreamCtx = Awaited<
  ReturnType<ChatOrchestratorHost['_prepareStreamSession']>
>;

/** 互斥锁 / 资源治理准入：跨 `try/finally` 共享（中止时返回值不交付，故原地写入） */
export interface StreamAttemptOwnership {
  mutexHeld: boolean;
  governorAdmitted: boolean;
  /** L3（2026-12-12）：尝试收口追踪（同一对象，收尾据此补写 `request/end`） */
  attempt: StreamAttemptTrace;
}

/**
 * 创建跨 `try/finally` 共享的所有权对象（**唯一构造点**）。
 *
 * 为什么把尝试收口追踪也放进来：`streamMessageFlow` 的函数行数受棘轮约束
 * （`function-size-baseline.json`：只允许缩小）⇒ 复用既有对象，不新增顶层 `const`。
 */
export function createStreamOwnership(): StreamAttemptOwnership {
  return {
    mutexHeld: false,
    governorAdmitted: false,
    attempt: { open: false, settled: false, threw: false },
  };
}

/** `turn/start` ↔ `turn/end` 配对追踪（中止补齐用；与调用方共享同一对象） */
export interface StreamTurnTrace {
  started: boolean;
  turnNo: number;
  ended: boolean;
}

/**
 * 尝试收口追踪（L3「尝试收口契约」，2026-12-12；`INV-EC-O6`）
 *
 * **为什么与调用方共享同一对象**：客户端中止时消费方 `.return()` 关闭本生成器 ⇒
 * 返回值不交付、`request/end` 也不会被本函数写到 ⇒ 事件流会留下"有 `request/start`
 * 无 `request/end`"的悬空尝试。共享对象让 `finalizeStreamFlow` 在收尾时补写一条
 * （归因 `aborted` / `error`，由 `threw` 区分）。
 */
export interface StreamAttemptTrace {
  /** 当前有已发出、尚未收口的请求 */
  open: boolean;
  /** 当前尝试已由本函数收口（正常出口写过 `request/end`） */
  settled: boolean;
  /** 调用方是否观察到异常穿透（决定补写归因为 `error` 还是 `aborted`） */
  threw: boolean;
  /** 当前尝试的 requestId（能拿才写） */
  requestId?: number;
  /** 当前尝试归属的 turn（能拿才写） */
  turn?: number;
}

/** 一次 step 尝试（含其重试）的入参：turn 边界准备 + 共享所有权 */
export interface StepAttemptInput {
  host: ChatOrchestratorHost;
  session: ChatSession;
  options?: StreamMessageOptions;
  turnModel?: string;
  assistantMessageId: string;
  streamSpan: PreparedStreamCtx['streamSpan'];
  streamAbortController: AbortController;
  mutex: PreparedStreamCtx['mutex'];
  activeClient: ToolAwareClient;
  toolDefinitions: ToolDefinition[];
  /** 本轮 API 消息（循环内可能被截断/追加续写消息而替换） */
  apiMessages: Array<Record<string, unknown>>;
  emitEvent: ReturnType<typeof makeEventEmitter>;
  turnTrace: StreamTurnTrace;
  ownership: StreamAttemptOwnership;
  /** P1 策略契约（由 turn 边界按 preset 解析后传入；本文件只读） */
  policy: AttemptPolicy;
}

/** step 尝试的终态交付（turn 边界据此做结果整形，不重新判定任何分支） */
export interface StepAttemptOutcome {
  finalResponse: ChatResponse | null;
  accumulatedContent: string;
  /** 循环内可能被替换（截断续写 / 降级指令注入 / 上下文截断）后的最终消息 */
  apiMessages: Array<Record<string, unknown>>;
  retryState: MaxOutputRetryState;
  streamErrorDetail?: string;
  currentTurnNo: number;
  currentRequestId?: number;
  streamStats: ReturnType<typeof createStreamLoopStats>;
}

export async function* runStepAttempt(
  input: StepAttemptInput
): AsyncGenerator<ChatStreamChunk, StepAttemptOutcome, unknown> {
  const {
    host,
    session,
    options,
    turnModel,
    assistantMessageId,
    streamSpan,
    streamAbortController,
    mutex,
    activeClient,
    toolDefinitions,
    emitEvent,
    turnTrace,
    ownership,
    policy,
  } = input;
  /** L3：尝试收口追踪（与调用方共享同一对象；收尾据此补写悬空尝试的 `request/end`） */
  const attemptTrace = ownership.attempt;
  let apiMessages = input.apiMessages;
  let finalResponse: ChatResponse | null = null;

  // P2-12: max_output 加倍重试
  // P3（2026-12-12）：策略改由 turn 边界准备阶段解析后传入（取值与改动前逐字相等）
  const initialMaxTokens =
    (options?.maxTokens as number | undefined) ?? policy.defaultMaxTokens;
  let retryState: MaxOutputRetryState = createMaxOutputRetryState(
    initialMaxTokens,
    policy.maxOutput
  );
  // R2（2026-09-06，走查 W2/W8）：max_tokens 截断且无正文时先做 1 次"降级重试"
  // （收敛指令 + 更小 maxTokens），不再直接"本轮作废"。严格限 1 次，防连环无效重试。
  let degradeRetryDone = false;

  // P1-7: 上下文溢出渐进降级
  const initialCtxLimit = resolveMaxContextTokens(turnModel);
  // 发送前截断上限（与 applyPreSendProtection 内部一致，用于重试轮次日志）
  const sendCtxLimit = initialCtxLimit;
  let ctxDegradation: DegradationState =
    createDegradationState(initialCtxLimit);

  let streamHadError = false;
  /** R-08：本轮流失败原因（写入 turn/end，便于事件侧归因） */
  let streamErrorDetail: string | undefined;
  // 流式统计（跨重试轮次，循环外声明供结束后日志使用）
  const streamStats = createStreamLoopStats();
  // chunk 泵状态（S4 片 A：逐帧处理外移 `../orchestrator/streamMessageChunkPump`）。
  // `accumulatedContent` 跨重试轮累加（截断续写依赖），每轮只在 `resetChunkPumpRound` 复位其余字段。
  const pumpState = createChunkPumpState(streamStats);
  // P0-fix: 防止重试循环重复写入 turn/start 事件
  // 当发生重试时（continue 或重新开始），不会重复写入相同 turn 编号的 turn/start
  let turnStarted = false;
  // P0-fix-2（2026-08-23）：缓存本 turn 的编号（turn/start 从事件日志恢复后写入，
  // turn/end 复用同一编号，保证 start/end 一致且重启后不重复）
  let currentTurnNo = 0;
  // P2-2（2026-09-23）：本轮（本请求尝试）的 `requestId` = `request/start` 的 seq。
  // **声明在 while 外**：成功分支之后（`pipeline.recordUsage()`）仍需用它写用量条；
  // 重试轮会整体覆盖为新一轮的 requestId。取不到 ⇒ undefined（完成侧不写该字段）。
  let currentRequestId: number | undefined;
  /**
   * 重试/终态提示落盘（P0 落盘缺口 2026-08-25：重试类提示写 `assistant/status`，
   * 刷新后回放可见）。P2-1c：单一 append 入口（失败不阻断主流程 · CS03）——
   * `yield` 侧仍留在各分支（生成器内不能经函数转发 `yield`）。
   */
  const persistStatusNotice = async (notice: RetryNotice): Promise<void> => {
    await emitEvent({
      // P3-7a: seq 由 append 原子分配（seq: 0）
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: notice.eventData,
    });
  };
  // L3（2026-12-12）：本次尝试是否已收口（幂等守卫）+ 本尝试起点（`durationMs` 用）。
  // **未用 try/finally 包裹循环体** —— 与 `endLlmRequestSpan` 同一先例（整体包裹会给既有
  // 数百行带来大范围缩进，违反"外科手术式修改"）⇒ 各退出路径显式调用 + 守护幂等；
  // 异常穿透 / 客户端中止这类"来不及显式调用"的路径由 `finalizeStreamFlow` 补写（共享 trace）。
  let attemptSettled = false;
  let attemptStartedAt = 0;
  /**
   * 本次尝试收口（落 `request/end`，`INV-EC-O6`）：每条 `request/start` 必配一条。
   *
   * `outcome` 由**判定分支**直接给出（`planRetryStep` 的 `plan.outcome` / 降级判定 / 中止判定），
   * 本函数不写映射表 ⇒ 归因与判据同源（读端不按文案反推，CS02）。
   */
  const settleAttempt = async (
    outcome: RequestEndOutcome,
    stopReason?: string
  ): Promise<void> => {
    if (attemptSettled) return;
    attemptSettled = true;
    attemptTrace.settled = true;
    attemptTrace.open = false;
    const appended = await endRequest(
      (sid, event) => host.appendStreamEvent(sid, event),
      session.id,
      currentRequestId,
      {
        outcome,
        turn: currentTurnNo > 0 ? currentTurnNo : undefined,
        stopReason,
        durationMs:
          attemptStartedAt > 0
            ? Math.max(0, Date.now() - attemptStartedAt)
            : undefined,
      }
    );
    if (!appended || !appended.ok) {
      logger.warn('request/end 事件追加失败（尝试结局归因）', {
        sessionId: session.id,
        outcome,
        reason: appended?.reason ?? 'append-threw',
      });
    }
  };
  // P2 修复（AB-1）：mutex 仅首轮获取（重试轮重复 acquire 会因 release 未执行而 30s 超时）
  // （`ownership.mutexHeld` 由调用方在 try 外持有 ⇒ 本生成器中止时外层 finally 仍可释放）
  while (true) {
    streamHadError = false;
    // L3：新一轮尝试 ⇒ 收口标记复位（保证「一条 start 一条 end」，不跨轮复用）
    attemptSettled = false;
    attemptStartedAt = 0;
    attemptTrace.open = false;
    attemptTrace.settled = false;
    host.unifiedTracker.resetStreamTokens(session.id);
    streamSpan.addEvent('streamMessage.llm.call', {
      'retry.count': retryState.retryCount,
      maxTokens: retryState.nextMaxTokens,
      'message.count': apiMessages.length,
    });
    // 诊断日志：实际发送前的 token 估算（含降级重试轮次，观察重试是否带上被截断后的消息）
    // 2026-08-19 根因①修复：改协作式估算，避免重试轮也同步阻塞
    const preSendEstimate = await estimateMessagesTokensCooperative(
      apiMessages as unknown as readonly {
        role?: string;
        content?: string | unknown;
      }[]
    );
    logger.info('streamMessage:token — 实际发送前', {
      sessionId: session.id,
      model: turnModel ?? 'unknown',
      retryCount: retryState.retryCount,
      messageCount: apiMessages.length,
      estimateTokens: preSendEstimate,
      sendCtxLimit,
    });
    // Think 标签擦洗（2026-08-31）：部分模型把 <think>/<response> 协议标签按纯文本输出
    // （截图文证：标签按正文渲染）。复用 StreamingThinkScrubber 跨 delta 状态机，
    // 在流式源头擦除 think 标签及内容、剥离 response 标签（保留内容）。
    // 每轮重试新建实例，避免上一轮残留的标签缓冲状态污染本轮。
    const thinkScrubber = new StreamingThinkScrubber();
    // L3（2026-12-12）P2：请求形状（消息 / maxTokens / signal / tools 是否下发）与发流由
    // 单一尝试原语给出（帧泵循环仍在本函数）
    const gen = runAttemptOnce({
      client: activeClient,
      messages: apiMessages,
      maxTokens: retryState.nextMaxTokens,
      signal: streamAbortController.signal,
      toolDefinitions,
      options,
    });

    beginStreamLoop(streamStats);
    // Fix A（2026-08-19）：等待模型首块（TTFB）期间每 10s 心跳保活——思考模型
    // （如 glm-5.2）TTFB 可达数十秒，叠加准备阶段后易击穿前端 60s 空闲超时；
    // 首块到达即退出轮询，后续流式块之间一般远小于空闲超时
    // Fix B（2026-08-20）：增加 TTFB 硬超时（默认 300s），防止 llama-server
    // 接受 TCP 但不返回响应头时无限等待（超时盲区：fetch→响应头阶段无超时保护）
    let result: Awaited<ReturnType<typeof gen.next>>;
    // TTFT 接线（2026-09-22）：请求起点与首块延迟**提升到块外** —— chunk 循环在其外，
    // 计算"首个 token 延迟"需与 TTFB 共用同一基准（语义不变：仍是开始等待的时刻）。
    let requestStartAt = 0;
    /** 本轮请求的端到端**首块（字节）**延迟；未等到首块 ⇒ 保持 null */
    let firstChunkElapsedMs: number | null = null;
    /** 本轮请求首个**内容 chunk** 时刻（正文擦洗后非空 / thinking 有内容）；无内容 ⇒ null
     *  （S4 片 A：与泵状态同源 —— `firstContentChunkAt` 已随泵外移，此处复位每轮字段） */
    resetChunkPumpRound(pumpState);

    // TR-20（2026-09-22）：启用 LLM 请求 OTel span。
    // 背景：`SessionTracing.startLLMRequestSpan` / `endLLMRequestSpan` 此前**全仓无调用方**
    // ⇒ `Liri.llm_request` 观测从未产生（详见 `.trae/specs/llm-request-otel-span.md`）。
    // 说明：`SessionTracing` 内部复用 `getOTelTracing()` 单例（`SessionTracing.ts:96-98`）
    // ⇒ 与既有 `ctx.streamSpan` **同一棵 trace 树**，不会产生第二套 trace。
    const llmTracing = getSessionTracing();
    const llmSpan = llmTracing.startLLMRequestSpan(turnModel ?? 'unknown', {
      querySource: 'chat:streamMessageFlow',
    });
    /** 本轮请求是否失败（catch 内置 true 供 span 的 `success` 判定 —— `streamHadError` 在降级重试路径不置位） */
    let llmRequestFailed = false;
    let llmErrorMessage: string | undefined;
    /** span 是否已结束（**幂等守卫**：多条退出路径各自调用，重复调用无害） */
    let llmSpanEnded = false;
    /**
     * 结束本轮 `llm_request` span。
     *
     * **未**用 `try/finally` 包裹整个请求体：那会给既有数十行代码带来大范围缩进改动
     * （违反"外科手术式修改"），故改用「幂等守卫 + 各退出路径显式调用」。
     */
    const endLlmRequestSpan = (): void => {
      if (llmSpanEnded) return;
      llmSpanEnded = true;
      try {
        llmTracing.endLLMRequestSpan(llmSpan, {
          success: !llmRequestFailed,
          error: llmErrorMessage,
          // **真 TTFT**（首个内容 chunk）；无内容 chunk（纯 tool_call 响应）⇒ 不传，
          // **不拿 TTFB 冒充**（TR-20 的教训：口径必须与字段名一致）
          ttftMs:
            pumpState.firstContentChunkAt !== null
              ? pumpState.firstContentChunkAt - requestStartAt
              : undefined,
        });
      } catch (e) {
        // @ignore-catch — 观测失败不阻断对话主流程（CS03）
        logger.debug('streamMessageFlow: llm_request span 结束失败', {
          sessionId: session.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    };
    {
      const TTFB_MAX_WAIT_MS = Number(
        configManager.env('TTFB_MAX_WAIT_MS') ??
          String(policy.firstChunkTimeoutMs)
      );
      // P2-2（2026-09-23）：**请求发出前**落 `request/start`（D4：失败也保留），
      // 取其被分配的 seq 作为本请求的 requestId，贯穿到本请求的完成侧写入
      // （延迟条 / 用量条）。取不到 ⇒ 完成侧不写 requestId（缺省，不硬凑）。
      //
      // 位置说明：此处紧邻 `gen.next()`（下方）—— 请求真正发出即在其后；
      // 本仓 `turn/start` 的落盘点在该行**之后**（现有排布），故首轮 `turn` 尚未分配 ⇒
      // 载荷不带 turn（`turn` 为可选，不猜）；重试轮 currentTurnNo 已就绪则带上。
      currentRequestId = await startRequest(
        (sid, event) => host.appendStreamEvent(sid, event),
        session.id,
        {
          turn: currentTurnNo > 0 ? currentTurnNo : undefined,
          model: turnModel ?? options?.model,
          reason: 'chat',
        }
      );
      if (currentRequestId === undefined) {
        // 失败不阻断请求（CS03）；如实记录"本条完成事件将无可配对区间"
        logger.debug(
          'streamMessageFlow: request/start 追加失败（完成侧不带 requestId）',
          {
            sessionId: session.id,
            model: turnModel ?? 'unknown',
            retryCount: retryState.retryCount,
          }
        );
      }
      // 2026-12-25：模型请求发出前必须把 request/start 等已写事件 flush 到持久层；
      // 屏障失败 fail-closed，禁止继续调用 provider（对齐 DSH checkpoint policy）。
      await (host.ensureDurabilityBarrier
        ? host.ensureDurabilityBarrier(session.id, 'before_model_request')
        : Promise.resolve());
      requestStartAt = Date.now();
      // L3（2026-12-12）：本尝试已发出 ⇒ 标记"在飞但未收口"（中止时由收尾补写 request/end）
      attemptStartedAt = requestStartAt;
      attemptTrace.open = true;
      attemptTrace.requestId = currentRequestId;
      const firstNextPromise = gen.next();
      // S3（2026-12-11）：TTFB 心跳竞速外移为 `awaitFirstChunkWithHeartbeat`（原内联
      // `while (true)`）—— 本函数只保留 **step 边界**（尝试/重试循环）与 chunk 泵两个
      // 结构循环；语义逐字不变：每 10s 一条心跳 chunk、到点先落日志再抛。
      const firstChunkWait = yield* awaitFirstChunkWithHeartbeat({
        next: firstNextPromise,
        timeoutMs: TTFB_MAX_WAIT_MS,
        startedAt: requestStartAt,
        onHeartbeat: ({ remainingMs }) =>
          ({
            type: 'status',
            statusType: STATUS_TYPE.COMPACTION,
            phase: 'compacting',
            content: `等待模型响应（首块）... [剩余超时: ${Math.round(
              remainingMs / 1000
            )}s]`,
            sessionId: session.id,
          }) as ChatStreamChunk,
        onTimeout: ({ elapsedMs, heartbeatCount }) => {
          logger.error('compaction:ttfb_timeout', {
            sessionId: session.id,
            elapsedMs,
            heartbeatCount,
            model: turnModel ?? 'unknown',
            maxWaitMs: TTFB_MAX_WAIT_MS,
            apiMessageCount: apiMessages.length,
          });
          return new AppError(
            `模型首块响应超时（已等待 ${Math.round(
              elapsedMs / 1000
            )}s），可能原因：模型加载中、内存不足或服务未就绪。建议检查 llama-server 状态或更换较小模型。`,
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            'LLM_TTFB_TIMEOUT'
          );
        },
      });
      result = firstChunkWait.result;
      logger.info('compaction:ttfb_done', {
        sessionId: session.id,
        elapsedMs: firstChunkWait.elapsedMs,
        heartbeatCount: firstChunkWait.heartbeatCount,
        model: turnModel ?? 'unknown',
        apiMessageCount: apiMessages.length,
      });

      // 首块到达 ⇒ 记录端到端 TTFB（事件推迟到本轮请求结束后统一落盘：真 TTFT 需等首个
      // 「内容 chunk」，而纯 tool_call 响应可能没有 ⇒ 不在循环内埋点，避免指标整体丢失）。
      firstChunkElapsedMs = firstChunkWait.elapsedMs;
    }

    // Phase 1c: 流式水位监测
    // P2-1h（2026-10-10）：**节流决策 + 双载荷**外移为 `createWatermarkReporter`
    //（口径与事故背景见其头注）；日志与 `onProgress` 的**动作**留在此处。
    // 节流口径：normal ⇒ debug（**不节流**）；非 normal ⇒ 状态跃迁必记 + 同级每
    // WATERMARK_LOG_THROTTLE_MS 至多一条（此前 compact 级无节流 ⇒ 单会话单日 14852 条
    // warn，日志膨胀掩盖真因，见 `dev_docs/debug-long-task-interrupt.md`）。
    const WATERMARK_LOG_THROTTLE_MS = 15_000;
    const watermarkReporter = createWatermarkReporter(
      session.id,
      WATERMARK_LOG_THROTTLE_MS
    );
    host.unifiedTracker.startStreamingCheck((state) => {
      const sample = watermarkReporter.sample(state, Date.now());
      if (sample.logLevel === 'debug') {
        logger.debug('流式输出中上下文水位（normal）', sample.logPayload);
      } else if (sample.logLevel === 'warn') {
        logger.warn('流式输出中上下文水位告警', sample.logPayload);
      }
      options?.onProgress?.(sample.progress);
    }, session.id);

    if (!ownership.mutexHeld) {
      logger.info('获取互斥锁(首轮)', { sessionId: session.id });
      // A5：准入登记（在飞视图 + 并发达上限仅告警；不拦截）
      // P26-1 §9.4（D7=b）：超限且无可抢占候选 ⇒ **排队等待名额**（超时 = D12「告警 + 放行」）
      await getResourceGovernor().acquire({
        sessionId: session.id,
        priority: options?.priority ?? DEFAULT_REQUEST_PRIORITY,
      });
      ownership.governorAdmitted = true;
      await mutex.acquire();
      ownership.mutexHeld = true;
    }

    // M1 事件溯源：流式开始前追加 turn/start 事件
    // P2-1l（2026-10-10）：写入单元（恢复最大 turn + 仅首轮 + 失败留痕）外移为
    // `startStreamTurn`（P0-fix / P0-fix-2 动因见其头注）；跨 `if` 的可变状态留在本处。
    if (!turnStarted) {
      const admissionSource = admissionSourceFromEntry(options);
      const turn = await startStreamTurn({
        host,
        sessionId: session.id,
        source: isBackgroundAdmissionSource(admissionSource)
          ? 'background'
          : 'user_input',
      });
      if (turn.started) {
        currentTurnNo = turn.turnNo;
        turnStarted = true;
        turnTrace.started = true;
        turnTrace.turnNo = turn.turnNo;
        // L3：turn 在请求发出后分配 ⇒ 补齐「本尝试归属的 turn」（中止补写时用）
        attemptTrace.turn = turn.turnNo;
      }
    }

    // KB-EVENT-BATCH（thinking 防抖）与 STAGE-A（正文批量落盘）两个 flush 触发器、
    // 以及 chunk 泵的逐帧处理，已外移 `../orchestrator/streamMessageChunkPump`（口径见其模块头注）。
    // 声明在 try 外：catch（流中断）路径也需 flush（KB-EVENT-BATCH-FLUSH）⇒ 实现与泵共用。

    // G-8（2026-10-18）：流式 **chunk 级**输出护栏接入点（评审门禁 `default-off-switches-review-gates.md` §2-#1①）。
    // 循环外快照一次（热路径不逐 chunk 排序）；`OUTPUT_GUARD=false` 默认 ⇒ 空数组 ⇒ 泵内分支整体跳过（零变更零开销）。
    // 边界（如实）：跨 chunk 边界的密钥形态单 chunk 可能漏检 —— 终稿护栏（guardFinalOutput）仍对完整正文兜底；
    // 本接入点缩短「敏感内容已流出/已落盘」的暴露窗口。打码在 buffer/yield **之前** ⇒ 所见即所存（§1.6）。
    const pumpIo: ChunkPumpIo = {
      host,
      sessionId: session.id,
      assistantMessageId,
      turnModel,
      emitEvent,
      thinkScrubber,
      chunkOutputGuards: getOutputGuardRegistry().list(),
    };

    try {
      while (!result.done) {
        // S4 片 A（2026-12-12）：逐帧处理（擦洗 / chunk 级护栏 / 入缓冲与批量 flush /
        // yield 正文与 thinking）外移 `consumeStreamFrame`；本处只保留泵循环与 chunk 间等待。
        yield* consumeStreamFrame({
          chunk: result.value as string | ThinkingProviderChunk,
          state: pumpState,
          io: pumpIo,
        });
        // M1-T1.2（2026-08-31）：chunk 间空闲竞速超时 —— provider 中途停滞（TCP 半开/
        // 推理服务僵死）会挂住 chunk 循环（abort 依赖 provider 正确响应 signal）。
        // N-12 后续（2026-11-06）：改为 10s 一片 + 心跳日志（`chunk_idle_heartbeat`），
        // 不再是一次 120s 静默竞速（等待逻辑见 `../orchestrator/chunkIdleWait`）。
        const IDLE_CHUNK_TIMEOUT_MS = Number(
          configManager.env('STREAM_IDLE_TIMEOUT_MS') ?? '120000'
        );
        result = await awaitNextChunkWithHeartbeat({
          next: gen.next(),
          timeoutMs: IDLE_CHUNK_TIMEOUT_MS,
          timeoutMessage: `流式响应停滞超过 ${Math.round(IDLE_CHUNK_TIMEOUT_MS / 1000)}s（模型无输出），流已终止。可重试或检查推理服务状态。`,
          onHeartbeat: ({ waitedMs, remainingMs }) =>
            logger.warn('streamMessage:chunk_idle_heartbeat', {
              sessionId: session.id,
              model: turnModel ?? 'unknown',
              waitedMs,
              remainingMs,
              timeoutMs: IDLE_CHUNK_TIMEOUT_MS,
              accumulatedContentLength: pumpState.accumulatedContent.length,
            }),
        });
      }
      // 流尾收口（flush thinking → 擦洗残留过护栏 → 入缓冲 → flush 正文 → yield 残留）
      // 顺序即契约（Write-Ahead，§1.6），随帧处理一并外移 `finishChunkPump`。
      yield* finishChunkPump({ state: pumpState, io: pumpIo });
    } catch (genErr) {
      // TR-20：标记本轮失败（供 span 的 `success` 判定）；错误信息截断后写入 span
      llmRequestFailed = true;
      llmErrorMessage = (
        genErr instanceof Error ? genErr.message : String(genErr)
      ).slice(0, 200);
      // M1-INV①（2026-08-31）：中断时 scrubber 跨 chunk 缓冲的半截标签内容
      // 属"未 yield 给前端"的内容，按不变量①不落盘（所见即所存）；
      // 记录丢弃长度供排查"流末尾少一段"类反馈。
      const scrubResidualOnAbort = thinkScrubber.flush();
      if (scrubResidualOnAbort) {
        logger.warn('streamMessage:流中断，scrubber 缓冲的未展示内容已丢弃', {
          sessionId: session.id,
          droppedLength: scrubResidualOnAbort.length,
        });
      }
      // KB-EVENT-BATCH-FLUSH（2026-08-29）：流中断/异常时 flush 防抖缓冲的
      // thinking——原仅在正常结束路径 flush，中断（网络断/超时/abort）时最后
      // 一批 thinking chunk 丢失且无日志。flush 后记录中断落盘。
      try {
        await flushThinkingEvents(pumpState, pumpIo);
        logger.warn('streamMessage:流中断，thinking 防抖缓冲已落盘', {
          sessionId: session.id,
        });
      } catch {
        // @ignore-catch — flush 失败不阻断错误处理主流程
      }
      // STAGE-A/A-2①：流中断 flush text 缓冲（已 yield 的正文必须落盘，M1-INV①）
      try {
        await host.flushStreamEventBuffer(session.id);
        logger.warn('streamMessage:流中断，text 缓冲已落盘', {
          sessionId: session.id,
        });
      } catch {
        // @ignore-catch — flush 失败不阻断错误处理主流程
      }
      // 2026-10-19：预期中断不是「流失败」⇒ 不降级/不重试，也不落 system/error、不发 error chunk
      const expectedAbort = isAbortReason(genErr);
      if (!expectedAbort) {
        await applyErrorCalibration(
          genErr,
          apiMessages,
          session.id,
          turnModel ?? options?.model
        );
        // L3/P1：「是否允许上下文降级」由策略给出（turn 允许；step 不降级，由 turn 级预算兜住）
        const degradationResult: DegradationResult = policy.allowContextDegrade
          ? tryDegradeContext(ctxDegradation, genErr)
          : {
              limit: ctxDegradation.currentLimit,
              shouldRetry: false,
              state: ctxDegradation,
            };
        if (degradationResult.shouldRetry) {
          logger.warn('chat:context_degraded — 降低上下文窗口重试', {
            sessionId: session.id,
            from: initialCtxLimit,
            to: degradationResult.limit,
            degradationCount: ctxDegradation.degradationCount,
          });
          const warning = getDegradationWarning(ctxDegradation);
          if (warning) {
            yield {
              type: 'context_state',
              content: warning,
              sessionId: session.id,
              // P2-1d-4（S6）：水位载荷构造外移为纯函数（见 `streamMessageHelpers`）
              watermarkState: buildDegradationWatermark(
                degradationResult.limit,
                ctxDegradation.originalLimit
              ),
            } as ChatStreamChunk;
          }
          await host.truncateApiMessages(
            apiMessages,
            degradationResult.limit,
            session.id,
            options?.maxTokens
          );
          endLlmRequestSpan(); // TR-20：降级重试前结束本轮 span（下一轮会新建）
          // L3：本轮尝试以「上下文降级重试」收口（修复前此处只有 logger + 前端 chunk，
          // 事件流里节奏为 start → start，缺失归因 ⇒ 静默重试）
          await settleAttempt(REQUEST_END_OUTCOME.contextDegradedRetry);
          continue;
        }
      }

      streamHadError = true;
      await handleError(genErr, {
        module: 'chat:ChatManager',
        action: 'streamMessage_genIteration',
        context: { sessionId: session.id },
      });
      if (!expectedAbort) {
        const errorMsg =
          genErr instanceof Error
            ? genErr.message.slice(0, 200)
            : String(genErr).slice(0, 200);
        streamErrorDetail = errorMsg;
        // P0/P2-1c：错误落 system/error（单一 append 入口，见 streamMessageEvents.ts）
        await emitEvent({
          type: 'system/error',
          schemaVersion: 1,
          seq: 0, // P3-7a：seq 由 append 原子分配
          time: Date.now(),
          sessionId: session.id,
          data: { module: 'chat:ChatManager', message: errorMsg },
        });
        yield {
          type: 'error',
          content: getStreamInterruptContent(genErr, errorMsg),
          sessionId: session.id,
          // P1-1：结构化错误码——前端据此识别可恢复中断（避免字符串匹配，CS02）
          errorCode: 'STREAM_INTERRUPTED',
        } as ChatStreamChunk;
      }
      // TR-20：本轮失败 ⇒ 结束 span（success:false + error 一并写入，失败同样有诊断价值）
      endLlmRequestSpan();
      // L3（2026-12-12）：本轮尝试收口 —— 预期中断（客户端中止 / 显式 abort）标 `aborted`，
      // 其余标 `error`（`INV-EC-O2` 如实归因；不把"被中止"记成"失败"）
      await settleAttempt(
        expectedAbort ? REQUEST_END_OUTCOME.aborted : REQUEST_END_OUTCOME.error
      );
    }

    if (!streamHadError) {
      finalResponse = result.value as unknown as ChatResponse;
      logFinalRawResponse(session.id, finalResponse);

      // TTFT 接线（2026-09-22）：本轮请求的延迟指标**汇总为一条**事件落盘。
      //
      // **口径如实**：`ttfb` = 端到端**首块（字节）**延迟；`ttft` = 端到端**首个内容
      // chunk**（正文擦洗后非空 / thinking 有内容）延迟。两者**均含准备阶段**
      // （API 消息构建 / 压缩估算等），**不等于纯模型生成延迟** —— provider 侧的真值
      // 见 TR-20（D5 切换后该属性名为 `liri.ttft_ms`；其语义仍为 TTFB，需另行修正）。
      //
      // **只对成功请求落盘**：失败请求已有 `system/error` 事件（catch 块），且 catch 内
      // 存在 `continue`（上下文降级重试）等多条退出路径，避免重复埋点。
      // **纯 tool_call 响应可能无内容 chunk** ⇒ `ttft` 缺省不写（不拿 ttfb 冒充 ttft）。
      //
      // P2-2（2026-09-23）：携带本请求的 `requestId`（= 同请求 `request/start` 的 seq）
      // ⇒ 与**用量条**（`ChatManager.recordChatResponseUsage`）归并到同一请求区间。
      // 拿不到（start 落盘失败）⇒ 不写该字段，读端如实视为"无可配对区间"。
      if (firstChunkElapsedMs !== null) {
        // P2-1m（2026-10-10）：载荷构造外移为**纯函数**（`buildRequestTimingPayload`；
        // `ttfb`/`ttft`/`requestId` 三字段的"有值才写"口径见其头注）。
        const requestTiming = buildRequestTimingPayload({
          ttfbMs: firstChunkElapsedMs,
          ttftAt: pumpState.firstContentChunkAt,
          requestStartAt,
          requestId: currentRequestId,
        });
        const timingAppend = await host.appendStreamEvent(session.id, {
          type: 'metric/timing',
          seq: 0, // seq 由 append 原子分配
          time: Date.now(),
          sessionId: session.id,
          data: requestTiming,
        });
        if (!timingAppend.ok) {
          logger.warn('metric/timing 事件追加失败（请求延迟）', {
            sessionId: session.id,
            reason: timingAppend.reason,
          });
        }
      }

      // TR-20：本轮成功 ⇒ 结束 span（含真 TTFT；无内容 chunk 时不带 ttftMs）
      endLlmRequestSpan();
    } else {
      finalResponse = { finishReason: 'error' } as unknown as ChatResponse;
      break;
    }

    // P2-12: 检查是否需要加倍重试
    // 防御：result.value 可能为 undefined（模型空响应），as 断言不改变运行时值，
    // 直接访问 .stop_reason 会抛 undefined is not an object，故用可选链降级。
    // P2（2026-12-12）：停止原因由统一结果判定给出（不再就地 `as` 断言字段）
    const aiStopReason = buildAttemptResult(finalResponse).stopReason;
    // P2-1d-3（S6）判据 + S4 片 B（2026-12-12）"判据 → 计划"外移 `planRetryStep`：
    // 分支判据仍是 `decideTruncationStep`（唯一），计划（下一轮 retryState / apiMessages /
    // 提示载荷）在纯函数里算；**动作**（日志 / 落盘 / yield / `continue` / `break`）留在本函数。
    const plan = planRetryStep({
      stopReason: aiStopReason,
      accumulatedContent: pumpState.accumulatedContent,
      retryState,
      degradeRetryDone,
      apiMessages,
      cfg: policy.maxOutput,
      sessionId: session.id,
    });
    retryState = plan.retryState;

    if (plan.kind === 'degrade') {
      degradeRetryDone = plan.degradeRetryDone;
      apiMessages = plan.apiMessages;
      logger.info('maxOutputRetry:degrade_retry_once', {
        sessionId: session.id,
        retryCount: retryState.retryCount,
        truncatedMaxTokens: plan.truncatedMaxTokens,
        degradeMaxTokens: plan.degradeMaxTokens,
        model: turnModel ?? options?.model,
      });
      await persistStatusNotice(plan.notice);
      yield plan.notice.chunk;
      // L3：本轮尝试以「预算降级重试」收口（归因取自计划，不在此写映射表）
      await settleAttempt(plan.outcome, aiStopReason);
      // 复用既有重发循环（while(true) + retryState.shouldRetry）执行降级轮，
      // 与"上下文溢出降级后 continue 重发"同一模式；不落入下方通用
      // "以更大 token 限制重试"提示块（该提示语义仅适用于有正文续写）。
      continue;
    }

    if (plan.kind === 'give-up') {
      logger.warn(
        'maxOutputRetry: max_tokens 截断且无正文，降级重试一轮后仍无产出，结束本轮',
        {
          sessionId: session.id,
          retryCount: retryState.retryCount,
          currentMaxTokens: retryState.currentMaxTokens,
          model: turnModel ?? options?.model,
        }
      );
      await persistStatusNotice(plan.notice);
      yield plan.notice.chunk;
      // L3：本轮尝试以「降级后仍无产出」收口（give_up）
      await settleAttempt(plan.outcome, aiStopReason);
      break;
    }

    if (plan.kind === 'stop') {
      // L3：收口归因由纯函数给出 —— `success`（正常结束）与 `truncated_exhausted`
      // （截断但重试预算耗尽，正文可能不完整）**不可混为一种**（INV-EC-O2 如实归因）
      await settleAttempt(plan.outcome, aiStopReason);
      break;
    }

    // grow：以更大预算**续写**（消息对已在计划里追加；正文保留，不清空）
    apiMessages = plan.apiMessages;
    // P2（2026-08-26）：截断重试可观测性——记录 max_tokens 续写重试轮次与累计内容
    streamSpan.addEvent('streamMessage.maxTokensRetry', {
      'retry.count': retryState.retryCount,
      'next.maxTokens': retryState.nextMaxTokens,
      'accumulated.contentLength': pumpState.accumulatedContent.length,
      continueInjected: pumpState.accumulatedContent.length > 0,
    });

    logger.info('maxOutputRetry: retrying with increased maxTokens', {
      sessionId: session.id,
      retryCount: retryState.retryCount,
      nextMaxTokens: retryState.nextMaxTokens,
      previousContentLength: pumpState.accumulatedContent.length,
    });
    await persistStatusNotice(plan.notice);
    yield plan.notice.chunk;
    // L3：本轮尝试以「截断续写」收口（下一轮的预算由 plan.retryState 决定）
    await settleAttempt(plan.outcome, aiStopReason);
  }

  return {
    finalResponse,
    accumulatedContent: pumpState.accumulatedContent,
    apiMessages,
    retryState,
    streamErrorDetail,
    currentTurnNo,
    currentRequestId,
    streamStats,
  };
}
