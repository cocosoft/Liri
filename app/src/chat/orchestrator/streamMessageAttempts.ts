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
 * streamMessageAttempts —— turn 边界（尝试/重试循环）主体（S4 切分第 1 片）
 *
 * **来源**：`streamMessageFlow.runStreamMessage` 的 `while (true)` 尝试循环
 * （上下文溢出降级重试 / max_tokens 截断续写 / TTFB 超时 / chunk 泵 / 事件落盘）整段外移为
 * **内层 async generator**（先例 `streamMessageToolLoop` / `buildStreamApiMessages`）：
 * 调用方 `yield*` 逐帧转发，chunk 顺序与心跳 / 落盘语义**逐字不变**。
 *
 * **跨边界可变状态（如实）**：
 * - 循环后仍被调用方消费的值（`finalResponse` / `accumulatedContent` / `apiMessages` /
 *   `retryState` / `streamErrorDetail` / `currentTurnNo` / `currentRequestId` / `streamStats`）
 *   ⇒ 经返回值回传；
 * - **必须跨 `try/finally` 可见**的互斥锁 / 治理准入（客户端中止时生成器被 `.return()`
 *   关闭，返回值不交付，而外层 `finally` 仍需释放）⇒ 经 `ownership` 共享对象**原地**写入。
 *
 * 日志 module 名仍为 `chat:streamFlow`（与拆分前一致）。
 */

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
import { runOutputGuards } from '@openliri/infra/security';
import {
  createMaxOutputRetryState,
  advanceMaxOutputRetry,
  type MaxOutputRetryState,
} from '@modules/ai';
import {
  createDegradationState,
  tryDegradeContext,
  getDegradationWarning,
  type DegradationState,
} from '@modules/ai';
import { resolveMaxContextTokens } from '../services/ChatHelper';
import { getStreamInterruptContent } from './toolErrorMessages.js';
import { estimateMessagesTokensCooperative } from '@modules/ai';
import {
  applyErrorCalibration,
  createStreamLoopStats,
  beginStreamLoop,
  countStreamChunk,
  logFinalRawResponse,
} from './preSendContextProtection.js';
import { decideTruncationStep } from './streamMessageTruncationStep.js';
import {
  awaitFirstChunkWithHeartbeat,
  awaitNextChunkWithHeartbeat,
} from './chunkIdleWait.js';
import { createWatermarkReporter } from './streamMessageWatermark.js';
import { startStreamTurn } from './streamMessageTurnStart.js';
// P2-2（2026-09-23）：请求边界事件（request/start；requestId = 该事件的 seq）
import { startRequest } from '../services/requestBoundary.js';
// A5（2026-10-05）：跨会话资源治理准入点
import { getResourceGovernor } from '@modules/resourceGovernor';
import { DEFAULT_REQUEST_PRIORITY } from '@modules/types/requestPriority';
// B5-2㊸/㊹ 合一：THINKING_BATCH_SIZE / THINKING_BATCH_MS 唯一真源在 ../streamingLlm.js
import { THINKING_BATCH_SIZE, THINKING_BATCH_MS } from '../streamingLlm.js';
import {
  _DEGRADE_CONVERGE_HINT,
  buildDegradationWatermark,
  TRUNCATION_DEGRADE_RETRY_NOTICE,
  TRUNCATION_NO_CONTENT_FINAL_NOTICE,
  truncationLargerBudgetNotice,
  buildTruncationContinueMessages,
  buildRequestTimingPayload,
} from './streamMessageHelpers.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { makeEventEmitter } from './streamMessageEvents.js';
import type {
  ChatResponse,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ChatMessage, ThinkingProviderChunk } from '@modules/ai';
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
}

/** `turn/start` ↔ `turn/end` 配对追踪（中止补齐用；与调用方共享同一对象） */
export interface StreamTurnTrace {
  started: boolean;
  turnNo: number;
  ended: boolean;
}

export interface StreamAttemptsInput {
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
}

export interface StreamAttemptsResult {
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

export async function* runStreamAttempts(
  input: StreamAttemptsInput
): AsyncGenerator<ChatStreamChunk, StreamAttemptsResult, unknown> {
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
  } = input;
  let apiMessages = input.apiMessages;
  let accumulatedContent = '';
  let finalResponse: ChatResponse | null = null;

  // P2-12: max_output 加倍重试
  const MAX_OUTPUT_RETRY_CFG = { maxRetries: 3, maxOutputLimit: 64000 };
  const initialMaxTokens = (options?.maxTokens as number | undefined) ?? 4096;
  let retryState: MaxOutputRetryState = createMaxOutputRetryState(
    initialMaxTokens,
    MAX_OUTPUT_RETRY_CFG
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
  // P2 修复（AB-1）：mutex 仅首轮获取（重试轮重复 acquire 会因 release 未执行而 30s 超时）
  // （`ownership.mutexHeld` 由调用方在 try 外持有 ⇒ 本生成器中止时外层 finally 仍可释放）
  while (true) {
    streamHadError = false;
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
    const gen = activeClient.streamMessage(
      apiMessages as unknown as ChatMessage[],
      {
        ...options,
        maxTokens: retryState.nextMaxTokens,
        signal: streamAbortController.signal,
        tools:
          toolDefinitions.length > 0
            ? (toolDefinitions as unknown as ToolDefinition[])
            : undefined,
      }
    );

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
    /** 本轮请求首个**内容 chunk** 时刻（正文擦洗后非空 / thinking 有内容）；无内容 ⇒ null */
    let firstContentChunkAt: number | null = null;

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
            firstContentChunkAt !== null
              ? firstContentChunkAt - requestStartAt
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
        configManager.env('TTFB_MAX_WAIT_MS') ?? '300000'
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
      requestStartAt = Date.now();
      const firstNextPromise = gen.next();
      // S3（2026-12-11）：TTFB 心跳竞速外移为 `awaitFirstChunkWithHeartbeat`（原内联
      // `while (true)`）—— 本函数只保留 **turn 边界**（下方重试/降级循环）与 ReAct 骨架的
      // **step** 两个结构循环；语义逐字不变：每 10s 一条心跳 chunk、到点先落日志再抛。
      const firstChunkWait = yield* awaitFirstChunkWithHeartbeat({
        next: firstNextPromise,
        timeoutMs: TTFB_MAX_WAIT_MS,
        startedAt: requestStartAt,
        onHeartbeat: ({ remainingMs }) =>
          ({
            type: 'status',
            statusType: 'compaction',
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
      const turn = await startStreamTurn({ host, sessionId: session.id });
      if (turn.started) {
        currentTurnNo = turn.turnNo;
        turnStarted = true;
        turnTrace.started = true;
        turnTrace.turnNo = turn.turnNo;
      }
    }

    // KB-EVENT-BATCH（2026-08-29）：thinking 事件防抖合并——推理模型 thinking
    // chunk 可达数十万条，逐条落盘使 events.jsonl 膨胀到 90MB+，会话加载 O(N²)
    // 卡死（"重启后打不开"）。累积后按条数/时间合并为一条事件，内容全保留。
    // 声明在 try 外：catch（流中断）路径也需 flush（KB-EVENT-BATCH-FLUSH）。
    // B5-2㊸/㊹：THINKING_BATCH_SIZE / THINKING_BATCH_MS 已合一（真源 ../streamingLlm.js）
    let thinkingAccum: string[] = [];
    let lastThinkingFlushAt = Date.now();
    const flushThinkingEvents = async () => {
      if (thinkingAccum.length === 0) return;
      const joined = thinkingAccum.join('');
      thinkingAccum = [];
      lastThinkingFlushAt = Date.now();
      // M1-INV①（2026-08-31）：thinking 批量落盘失败可观测（§1.6 防抖窗口内
      // 已 yield 内容若此刻进程退出将丢失，warning 是排查"刷新后思考丢失"的锚点）。
      // P2-1c：失败留痕收敛到**单一实现**（`warn` 级，见 streamMessageEvents.ts）。
      await emitEvent(
        {
          // P3-7a: seq 由 append 原子分配（seq: 0）
          type: 'assistant/thinking',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId: session.id,
          data: { content: joined, messageId: assistantMessageId },
        },
        'warn'
      );
    };

    // STAGE-A/A-2①（2026-09-02，v4 §5.2/§6.2）：正文 chunk 聚合落盘。长文场景
    // （HTML 日报单消息 2.1MB、10K+ chunks，P3-7f 实测单会话 10,455 事件）逐 chunk
    // 落盘使事件数 O(chunk) 膨胀、会话加载 O(N²) 恶化。缓冲实体已**下沉存储层**
    // （EventLogStorage.bufferTextChunk / flushTextBuffer）：
    //   - 所有权闭环（A-2①）：存储层 read/getTailSeq/append 前自动 flush →
    //     流进行中读路径也可见已入缓冲正文（所见即所存）
    //   - F-2 schema：flush 时按 messageId 聚合为 assistant/text-batch（data:
    //     { messageId, content }），回放侧按 seq 展开语义与逐条一致
    //   - A-1 批失败回退逐 chunk：由存储层 flushTextBuffer 内部执行
    // 本层仅保留 flush 触发策略（A-3：UTF-8 字节 ≥ 64KB 或距上次 flush ≥ 2s，
    // 先到先刷——chunk 长短差异悬殊，固定条数不适用）
    const TEXT_BATCH_MAX_BYTES = 64 * 1024;
    const TEXT_BATCH_MS = 2000;
    let textAccumBytes = 0;
    let lastTextFlushAt = Date.now();
    const flushTextBuffer = async (): Promise<void> => {
      textAccumBytes = 0;
      lastTextFlushAt = Date.now();
      try {
        await host.flushStreamEventBuffer(session.id);
      } catch (e) {
        // @ignore-catch — flush 失败由存储层逐条日志 + A-1 回退兜底（CS03），不阻断流式
        logger.warn('streamMessage:flushStreamEventBuffer 异常', {
          sessionId: session.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    };

    // G-8（2026-10-18）：流式 **chunk 级**输出护栏接入点（评审门禁 `default-off-switches-review-gates.md` §2-#1①）。
    // 循环外快照一次（热路径不逐 chunk 排序）；`OUTPUT_GUARD=false` 默认 ⇒ 空数组 ⇒ 下方分支整体跳过（零变更零开销）。
    // 边界（如实）：跨 chunk 边界的密钥形态单 chunk 可能漏检 —— 终稿护栏（guardFinalOutput）仍对完整正文兜底；
    // 本接入点缩短「敏感内容已流出/已落盘」的暴露窗口。打码在 buffer/yield **之前** ⇒ 所见即所存（§1.6）。
    const chunkOutputGuards = getOutputGuardRegistry().list();

    try {
      while (!result.done) {
        const chunk = result.value as string | ThinkingProviderChunk;
        if (typeof chunk === 'string') {
          countStreamChunk(streamStats, false);
          // Think 标签擦洗：擦除 <think>…</think>（含内容）、剥离 <response> 标签（保留内容）。
          // 擦洗后为空（整块是标签或思考内容）→ 跳过累积、落盘与 yield。
          // token 水位统计仍用原始 chunk（思考内容同样消耗输出 token）。
          let scrubbedContent = thinkScrubber.scrub({
            content: chunk,
            isComplete: false,
          }).content;
          if (scrubbedContent && chunkOutputGuards.length > 0) {
            const gated = runOutputGuards(chunkOutputGuards, scrubbedContent);
            if (gated.blocked || gated.redactedBy.length > 0) {
              // 不落原文（与 P4 审计同口径：仅元数据）
              logger.warn('streamMessage:chunk_output_guard_applied', {
                sessionId: session.id,
                blocked: gated.blocked,
                redactedBy: gated.redactedBy,
                chunkLen: scrubbedContent.length,
              });
              scrubbedContent = gated.text;
            }
          }
          if (scrubbedContent) {
            // TTFT 接线（2026-09-22）：首个**产出可见正文**的 chunk ⇒ 首个 token。
            // 擦洗后为空（整块是 think 标签/思考内容）**不算** —— 模型未产出可见内容，
            // 计入会低报 TTFT。
            if (firstContentChunkAt === null) {
              firstContentChunkAt = Date.now();
            }
            accumulatedContent += scrubbedContent;
            host.unifiedTracker.onStreamChunk(chunk, session.id);

            // STAGE-A/A-2①（2026-09-02）：text chunk 入存储层缓冲（不落盘）；
            // flush 触发策略 A-3（64KB/2s 先到先刷）；落盘/聚合/回退在存储层
            await host.bufferStreamTextChunk(
              session.id,
              assistantMessageId,
              scrubbedContent
            );
            textAccumBytes += Buffer.byteLength(scrubbedContent, 'utf-8');
            if (
              textAccumBytes >= TEXT_BATCH_MAX_BYTES ||
              Date.now() - lastTextFlushAt >= TEXT_BATCH_MS
            ) {
              await flushTextBuffer();
            }

            yield {
              type: 'text',
              content: scrubbedContent,
              sessionId: session.id,
              messageId: assistantMessageId,
            };
          }
        } else if (chunk?.type === 'thinking') {
          countStreamChunk(streamStats, true);
          if (chunk.content) {
            // TTFT 接线（2026-09-22）：首个**有内容**的 thinking chunk 同样算首个 token
            // （推理模型的可见输出自思考开始）
            if (firstContentChunkAt === null) {
              firstContentChunkAt = Date.now();
            }
            host.unifiedTracker.onStreamChunk(
              typeof chunk.content === 'string'
                ? chunk.content
                : JSON.stringify(chunk.content),
              session.id
            );
          }

          // M1 事件溯源：thinking chunk 防抖合并落盘（KB-EVENT-BATCH）
          const thinkingContent =
            typeof chunk.content === 'string'
              ? chunk.content
              : JSON.stringify(chunk.content);
          thinkingAccum.push(thinkingContent);
          if (
            thinkingAccum.length >= THINKING_BATCH_SIZE ||
            Date.now() - lastThinkingFlushAt >= THINKING_BATCH_MS
          ) {
            await flushThinkingEvents();
          }

          const thinkingChunk: ChatStreamChunk = {
            type: 'thinking',
            content: chunk.content,
            sessionId: session.id,
            messageId: assistantMessageId,
          };
          yield thinkingChunk;
        }
        // M1-T1.2（2026-08-31）：chunk 间空闲竞速超时 —— provider 中途停滞（TCP 半开/
        // 推理服务僵死）会挂住 chunk 循环（abort 依赖 provider 正确响应 signal）。
        // N-12 后续（2026-11-06）：改为 10s 一片 + 心跳日志（`chunk_idle_heartbeat`），
        // 不再是一次 120s 静默竞速（等待逻辑见 `./chunkIdleWait`）。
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
              accumulatedContentLength: accumulatedContent.length,
            }),
        });
      }
      // 流结束：flush 剩余 thinking 增量（KB-EVENT-BATCH）
      await flushThinkingEvents();
      // Think 标签擦洗收尾：flush 跨 chunk 缓冲的标签残留（如流末尾未闭合的
      // "<response" 片段），残留内容作为最后一段正文补齐，避免尾部内容丢失。
      let thinkResidual = thinkScrubber.flush();
      // G-8：流尾残留同属外发 chunk，过同一护栏（默认空注册 ⇒ 跳过）
      if (thinkResidual && chunkOutputGuards.length > 0) {
        const gated = runOutputGuards(chunkOutputGuards, thinkResidual);
        if (gated.blocked || gated.redactedBy.length > 0) {
          logger.warn('streamMessage:chunk_output_guard_applied', {
            sessionId: session.id,
            blocked: gated.blocked,
            redactedBy: gated.redactedBy,
            chunkLen: thinkResidual.length,
            tailResidual: true,
          });
          thinkResidual = gated.text;
        }
      }
      if (thinkResidual) {
        accumulatedContent += thinkResidual;
        // STAGE-A/A-2①：残留正文入存储层缓冲，与流内 chunk 同批落盘（F-2）
        await host.bufferStreamTextChunk(
          session.id,
          assistantMessageId,
          thinkResidual
        );
        textAccumBytes += Buffer.byteLength(thinkResidual, 'utf-8');
      }
      // STAGE-A/A-2①：流结束 flush 剩余 text 缓冲（含收尾残留）——正文完整
      // 落盘（Write-Ahead，§1.6）后再 yield 残留内容
      await flushTextBuffer();
      if (thinkResidual) {
        yield {
          type: 'text',
          content: thinkResidual,
          sessionId: session.id,
          messageId: assistantMessageId,
        };
      }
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
        await flushThinkingEvents();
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
        const degradationResult = tryDegradeContext(ctxDegradation, genErr);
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
          ttftAt: firstContentChunkAt,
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
    const aiStopReason = (
      finalResponse as unknown as { stop_reason?: string } | null
    )?.stop_reason;
    // P2-1d-3（S6）：**纯决策**（分支判据）外移 `decideTruncationStep` —— 策略原文亦随迁
    // （见该模块头注）。**动作**（写事件 / yield / `continue` / `break`）留在本函数。
    const step = decideTruncationStep({
      stopReason: aiStopReason,
      hasContent: accumulatedContent.length > 0,
      degradeTried: degradeRetryDone,
      currentMaxTokens: retryState.currentMaxTokens,
    });
    if (step.kind === 'degrade') {
      // R2：截断无正文 → 降级重试（严格限 1 次，防连环无效重试）。不续写被截断的
      // 思考（无正文可续），而是注入收敛指令 + 更小 maxTokens 重新请求一轮——
      // 小预算迫使模型无法再次以思考占满输出窗口，只能给出简短结论或必要工具调用。
      degradeRetryDone = true;
      const truncatedMaxTokens = retryState.currentMaxTokens;
      // 收敛指令以 user 消息注入下一轮请求（仅请求上下文，不回写会话消息；
      // 与下方"有正文续写"追加 assistant/user 消息对的模式一致，最小侵入）
      apiMessages = [
        ...apiMessages,
        { role: 'user', content: _DEGRADE_CONVERGE_HINT },
      ];
      retryState = {
        ...retryState,
        currentMaxTokens: step.maxTokens,
        nextMaxTokens: step.maxTokens,
        shouldRetry: true,
      };
      logger.info('maxOutputRetry:degrade_retry_once', {
        sessionId: session.id,
        retryCount: retryState.retryCount,
        truncatedMaxTokens,
        degradeMaxTokens: step.maxTokens,
        model: turnModel ?? options?.model,
      });
      // P0 落盘缺口（2026-08-25）：重试类提示写 assistant/status，刷新后回放可见。
      // P2-1c：单一 append 入口（失败不阻断主流程 · CS03）
      await emitEvent({
        // P3-7a: seq 由 append 原子分配（seq: 0）
        type: 'assistant/status',
        schemaVersion: 1,
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          statusType: 'retry',
          content: TRUNCATION_DEGRADE_RETRY_NOTICE,
        },
      });
      yield {
        type: 'status',
        statusType: 'retry',
        content: TRUNCATION_DEGRADE_RETRY_NOTICE,
        sessionId: session.id,
      } as ChatStreamChunk;
      // 复用既有重发循环（while(true) + retryState.shouldRetry）执行降级轮，
      // 与"上下文溢出降级后 continue 重发"同一模式；不落入下方通用
      // "以更大 token 限制重试"提示块（该提示语义仅适用于有正文续写）。
      continue;
    }
    if (step.kind === 'give-up') {
      logger.warn(
        'maxOutputRetry: max_tokens 截断且无正文，降级重试一轮后仍无产出，结束本轮',
        {
          sessionId: session.id,
          retryCount: retryState.retryCount,
          currentMaxTokens: retryState.currentMaxTokens,
          model: turnModel ?? options?.model,
        }
      );
      // P0 落盘缺口（2026-08-25）：终态 status 提示写 assistant/status（非 compaction/心跳类）。
      // P2-1c：单一 append 入口（失败不阻断主流程 · CS03）
      await emitEvent({
        // P3-7a: seq 由 append 原子分配（seq: 0）
        type: 'assistant/status',
        schemaVersion: 1,
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          content: TRUNCATION_NO_CONTENT_FINAL_NOTICE,
        },
      });
      yield {
        type: 'status',
        content: TRUNCATION_NO_CONTENT_FINAL_NOTICE,
        sessionId: session.id,
      } as ChatStreamChunk;
      retryState = { ...retryState, shouldRetry: false };
    } else if (step.kind === 'grow') {
      retryState = advanceMaxOutputRetry(
        'max_tokens',
        retryState,
        MAX_OUTPUT_RETRY_CFG
      );
    } else {
      retryState = { ...retryState, shouldRetry: false };
    }

    if (!retryState.shouldRetry) break;

    // P2（2026-08-26）：截断重试可观测性——记录 max_tokens 续写重试轮次与累计内容
    streamSpan.addEvent('streamMessage.maxTokensRetry', {
      'retry.count': retryState.retryCount,
      'next.maxTokens': retryState.nextMaxTokens,
      'accumulated.contentLength': accumulatedContent.length,
      continueInjected: accumulatedContent.length > 0,
    });

    logger.info('maxOutputRetry: retrying with increased maxTokens', {
      sessionId: session.id,
      retryCount: retryState.retryCount,
      nextMaxTokens: retryState.nextMaxTokens,
      previousContentLength: accumulatedContent.length,
    });
    // P0 落盘缺口（2026-08-25）：retry 终态提示写 assistant/status。
    // P2-1c：单一 append 入口（失败不阻断主流程 · CS03）
    await emitEvent({
      // P3-7a: seq 由 append 原子分配（seq: 0）
      type: 'assistant/status',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: {
        statusType: 'retry',
        content: truncationLargerBudgetNotice(retryState),
      },
    });
    yield {
      type: 'status',
      statusType: 'retry',
      content: truncationLargerBudgetNotice(retryState),
      sessionId: session.id,
    } as ChatStreamChunk;
    // P0-2（2026-08-26）：截断重试改为"续写"而非"从头重发"——
    // ① 不再清空 accumulatedContent（原置空导致前端已显示内容"闪断重来"）；
    // ② 把已生成内容作为 assistant 上下文追加，指示模型从中断处继续，不重复已生成内容。
    // P2-1d-2：消息对构造外移为纯函数（`buildTruncationContinueMessages`）
    if (accumulatedContent.length > 0) {
      apiMessages = buildTruncationContinueMessages(
        apiMessages,
        accumulatedContent
      );
    }
  }

  return {
    finalResponse,
    accumulatedContent,
    apiMessages,
    retryState,
    streamErrorDetail,
    currentTurnNo,
    currentRequestId,
    streamStats,
  };
}
