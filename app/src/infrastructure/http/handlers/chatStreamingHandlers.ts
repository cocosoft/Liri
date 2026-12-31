/**
 * 流式聊天执行器 HTTP 处理器（P2 切片 58 / issue #1813 自 chat-handlers.ts 抽出）
 */
import type http from 'http';
import { randomUUID } from 'crypto';
import { handleError, AppError } from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { parseRequestPriority } from '@shared/types/request-priority';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import type {
  ChatRequest,
  ChatStreamChunk,
} from '@modules/runtime/api/CoreAPI';
import {
  DEFAULT_MODEL_SENTINEL,
  CLIENT_DISCONNECT_GRACE_MS,
} from '@openliri/infra/constants';
import { isMediaOutputToolName } from '@openliri/infra/utils/toolContract/toolRoles';
import { buildStreamChunkFrame, writeStreamTail } from './chatStreamFrames';
import { beginRun, hasSubscribers } from './streamAttachHub';
import { createGracefulDetach } from './streamDisconnectGrace';
import {
  getExecutionManager,
  getSessionOwner,
  resolveMessageOwnership,
  OWNERSHIP_POLL_MS,
  OWNERSHIP_WAIT_MS,
  type ExecutionLease,
} from '@openliri/service/execution';
import { feature } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import {
  emitOwnershipDecision,
  waitForOwnership,
} from '@openliri/service/execution';
import {
  getEventNotificationService,
  safeFlush,
  SSE_RESPONSE_HEADERS,
  buildRequestMetadata,
  abortSessionOnClose,
} from './chatHandlerSupport';
import type { ChatCompletionRequest } from './chatHandlerSupport';

const logger = getLogger('http:chat');

export async function acquireStreamExecution(
  request: ChatCompletionRequest,
  res: http.ServerResponse
): Promise<{
  executionId?: string;
  settle: (ok: boolean, reason?: string) => void;
} | null> {
  const clientSessionId = request.session_id;
  const executionManager =
    feature('CLIENT_STREAM_EXECUTION') && clientSessionId
      ? getExecutionManager()
      : undefined;
  // P36-b（2026-11-02）：入场时读"谁持有会话"（只读投影；灰度关 ⇒ 零开销/零行为）
  const ownershipOwner =
    feature('MESSAGE_OWNERSHIP') && clientSessionId
      ? await getSessionOwner(clientSessionId)
      : undefined;
  let executionLease: ExecutionLease | undefined =
    executionManager && clientSessionId
      ? executionManager.acquire(
          clientSessionId,
          request.message_id,
          ownershipOwner?.ticketId,
          request.workspace_path
        )
      : undefined;
  /** P36-b-4：本条消息的归属判定（无持有者信息 ⇒ undefined = 不参与行为判定） */
  let ownershipDecision: ReturnType<typeof resolveMessageOwnership> | undefined;
  if (ownershipOwner && executionLease && clientSessionId) {
    // `isCurrent()` 才是权威的"是否被占"：领取失败 ⇒ 本条以 QUEUED 排队（既有语义）
    ownershipDecision = resolveMessageOwnership({
      occupied: !executionLease.isCurrent(),
      ownerKind: ownershipOwner.kind,
    });
    emitOwnershipDecision({
      sessionId: clientSessionId,
      executionId: executionLease.executionId,
      decision: ownershipDecision,
      ownerKind: ownershipOwner.kind,
      ...(ownershipOwner.ticketId
        ? { ownerTicketId: ownershipOwner.ticketId }
        : {}),
      ...(request.message_id ? { messageId: request.message_id } : {}),
    });
  }
  // P36-b-4（2026-11-02）：`queue` 判定 ⇒ **有界等待**所有权（与渠道路径同一实现）；
  // 超时仍拿不到 ⇒ 如实拒绝（409 / `SESSION_BUSY`），**不静默并发**启动第二个执行。
  // 灰度：仅在 `MESSAGE_OWNERSHIP` 开（决定存在）且 `CLIENT_STREAM_EXECUTION` 开（有租约）时生效。
  if (
    ownershipDecision?.action === 'queue' &&
    executionManager &&
    clientSessionId &&
    executionLease &&
    !executionLease.isCurrent()
  ) {
    const waited = await waitForOwnership(
      () =>
        executionManager.acquire(
          clientSessionId,
          request.message_id,
          ownershipOwner?.ticketId,
          request.workspace_path
        ),
      { waitMs: OWNERSHIP_WAIT_MS, pollMs: OWNERSHIP_POLL_MS },
      executionLease
    );
    executionLease = waited.lease;
    if (!waited.admitted) {
      executionLease.release();
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: '会话正被自主执行占用（已等待超时），请稍后重试',
            type: 'session_busy',
            code: 'SESSION_BUSY',
          },
        })
      );
      return null;
    }
  }
  let executionSettled = false;
  /** 结算本次执行（幂等；fencing：被顶替/已终结 ⇒ 忽略，绝不改写新执行） */
  const settle = (ok: boolean, reason?: string): void => {
    if (!executionManager || !executionLease || executionSettled) return;
    executionSettled = true;
    try {
      if (ok) executionManager.complete(executionLease.executionId);
      else
        executionManager.fail(executionLease.executionId, reason ?? 'unknown');
    } catch {
      // @ignore-catch — fencing：执行已被顶替/已终结（STALE）⇒ 忽略
    }
    executionLease.release();
  };
  return { executionId: executionLease?.executionId, settle };
}

/**
 * 处理流式聊天完成请求
 */
export async function handleStreamingChat(
  res: http.ServerResponse,
  request: ChatCompletionRequest
): Promise<void> {
  const userMessage = request.messages[request.messages.length - 1];
  if (!userMessage || userMessage.role !== 'user') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: 'Last message must be from user',
          type: 'invalid_request_error',
        },
      })
    );
    return;
  }

  const otel = getOTelTracing();
  const streamSpan = otel.startSpanSafe('http:chat.stream', {
    'session.id': request.session_id ?? '',
    model: request.model ?? 'default',
  });
  streamSpan?.addEvent('sse.connection.established', {
    'session.id': request.session_id ?? '',
    model: request.model ?? 'default',
    hasImages: !!request.images?.length,
  });

  // P0-2（2026-10-10）：入场执行记账 + 归属等待必须在写 SSE 头**之前**完成 ——
  // 原实现先 writeHead(200) 再判 `acquireStreamExecution`，`SESSION_BUSY` 的 409
  // 落在已提交的响应上（writeHead 抛 ERR_HTTP_HEADERS_SENT 被吞），客户端只收到
  // 200 + UNKNOWN error 帧，排队/重试逻辑失效。
  let settleExecution: (ok: boolean, reason?: string) => void = () => {};
  const acquired = await acquireStreamExecution(request, res);
  if (!acquired) {
    otel.endSpanSafe(streamSpan, SpanStatusCode.ERROR, 'session_busy');
    return;
  }
  settleExecution = acquired.settle;
  const executionId = acquired.executionId;

  res.writeHead(200, SSE_RESPONSE_HEADERS);

  // 禁用响应缓冲，确保 SSE 数据立即发送
  safeFlush(res);

  // 禁用 TCP Nagle 算法，防止小数据包被合并延迟
  if (res.socket) {
    res.socket.setNoDelay(true);
  }

  // P0-fix: SSE 保活心跳，防止 NAT/代理静默断开 TCP 连接（每 15s 发送 SSE 注释行）
  const keepaliveInterval = setInterval(() => {
    try {
      logger.debug('SSE 保活心跳 tick', { sessionId: request.session_id });
      res.write(': heartbeat\n\n');
      // 2026-08-19：心跳写后必须 safeFlush，确保字节真正冲刷到 socket。
      // 否则心跳可能滞留在响应缓冲中，客户端 idle 计时不被重置，
      // 后端等待智谱 GLM 等长 TTFB 期间被前端误判为"流式响应超时"。
      safeFlush(res);
    } catch {
      logger.warn('SSE 心跳写入失败，停止保活');
      clearInterval(keepaliveInterval);
    }
  }, 15000);

  // AB-25 修复：会话 ID 兜底 — request.session_id 可能缺失（旧协议/异常请求），
  // 流 chunk 的 sessionId（ChatManager 实际会话 ID，_sessionAbortControllers 的键）
  // 到达后回填，保证 close 时能按真实会话 ID 中止流，避免互斥锁泄漏
  let activeSessionId = request.session_id;

  const responseId = `chatcmpl-${randomUUID().slice(0, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = request.model || DEFAULT_MODEL_SENTINEL;

  /**
   * 2026-11-18（Spec `.trae/specs/stream-attach.md` §5.2）：帧旁路 tee。
   *
   * 无会话 id 的请求（旧协议）⇒ 不 tee，attach 对这条流返回 404。
   */
  const attachRun = request.session_id
    ? beginRun(request.session_id, responseId)
    : null;
  let attachTerminalStatus: 'done' | 'aborted' | 'error' = 'done';
  let attachTerminationReason: string | undefined;

  /**
   * 2026-11-18（Spec `.trae/specs/stream-attach-grace.md` §3）：**泵与 HTTP 响应解耦**。
   *
   * - 未 detached：写 `res` + flush（旁路帧始终 publish 给 attach hub）；
   * - detached：只 publish，不碰已关闭的 res，循环**继续**推进生成器；
   * - `graceMs=0`（显式关闭 `LIRI_CLIENT_DISCONNECT_GRACE_MS=0`）：永远不会进入 detached，断开即中止；
   *   默认 30s（#2690）：断开后进入后台继续，宽限期内等 attach 接管。
   */
  const graceMs = CLIENT_DISCONNECT_GRACE_MS;
  const detachCtl = request.session_id
    ? createGracefulDetach({
        graceMs,
        sessionId: request.session_id,
        onDetach: () => clearInterval(keepaliveInterval),
        onAbort: () => abortSessionOnClose(activeSessionId),
        hasSubscribers,
      })
    : null;

  const writeFrame = (frame: string): void => {
    // 旁路先登记：attach 客户端的顺序只由 publish 顺序决定，与 res 是否存活无关
    attachRun?.publish(frame);
    if (detachCtl?.isDetached() || res.destroyed || res.writableEnded) return;
    res.write(frame);
    safeFlush(res);
  };

  // S1: 客户端断开时通知后端中止工具执行 — 补全 close → AbortController 链路
  // K4b（2026-09-06）：仅流式中才中止（正常收尾的 close 不误伤后台 PDL）
  // 2026-11-18：宽限期 > 0 时改为"进入后台"，中止由宽限定时器兜底（Spec §3.2）
  res.on('close', () => {
    clearInterval(keepaliveInterval);
    streamSpan?.addEvent('sse.client.disconnected');
    if (detachCtl?.tryDetach('close')) return;
    abortSessionOnClose(activeSessionId);
  });

  // 发送 role 和状态事件
  writeFrame(
    `data: ${JSON.stringify({
      id: responseId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        { index: 0, delta: { role: 'assistant' }, finish_reason: null },
      ],
    })}\n\n`
  );

  writeFrame(
    `data: ${JSON.stringify({
      id: responseId,
      object: 'chat.completion.chunk',
      created,
      model,
      __pyapp_type: 'status',
      __pyapp_status_type: 'ai_thinking',
      choices: [
        {
          index: 0,
          delta: { content: 'AI is thinking...' },
          finish_reason: null,
        },
      ],
    })}\n\n`
  );

  /** 生图完成事件 → SSE 转发（含结构化 resultData 用于前端渲染） */
  const onToolCompleted = (evt: { type: string; data: unknown }) => {
    const d = evt.data as {
      toolName: string;
      images?: unknown;
      toolCallId?: string;
      resultData?: unknown;
    };
    const rd = d.resultData as { pendingApproval?: boolean } | undefined;
    const isApprovalPending = rd?.pendingApproval === true;
    if (
      // A-4：媒体产物工具名 → 角色集合单一来源（见 utils/toolContract/toolRoles.ts）
      isMediaOutputToolName(d.toolName) ||
      // P2-2: 工具审批等待态信号（ask 决策）→ 前端渲染"⏳ 等待审批"
      isApprovalPending
    ) {
      // P1-2: 检查客户端是否断开，避免 EPIPE
      if (res.destroyed || res.writableEnded) return;
      writeFrame(
        `data: ${JSON.stringify({
          id: responseId,
          object: 'chat.completion.chunk',
          created,
          model,
          __pyapp_type: 'tool_completed',
          tool_name: d.toolName,
          tool_call_id: d.toolCallId,
          images: d.images,
          result_data: d.resultData,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: null,
            },
          ],
        })}\n\n`
      );
    }
  };

  // P0 增强：监听自动建项目事件
  let autoCreatedProjectMeta: Record<string, unknown> | null = null;
  const onAutoProjectCreated = (data: unknown) => {
    const d = data as Record<string, unknown>;
    if (d?.projectId) {
      autoCreatedProjectMeta = {
        action: 'suggest_navigate',
        target: `/projects?open=${d.projectId}`,
        label: '查看项目',
      };
    }
  };

  try {
    const coreAPI = getCoreAPI();
    const chatRequest: ChatRequest = {
      content: userMessage.content,
      stream: true,
      sessionId: request.session_id,
      messageId: request.message_id,
      assistantMessageId: request.assistant_message_id,
      // P0-2：执行标识外显（与渠道路径同一条记账链路；未开启灰度 ⇒ undefined = 零行为变更）
      executionId,
      metadata: buildRequestMetadata(request),
      images: request.images,
      model: request.model,
      temperature: request.temperature,
      top_p: request.top_p,
      max_tokens: request.max_tokens,
      systemPrompt: request.system_prompt,
      // SESS-06（2026-12-20）：透传续写载荷（此前 HTTP 层丢弃 ⇒ 重试从头生成）
      continue_from: request.continue_from,
      // P26-1 §9.1（2026-10-07）：优先级透传（边界白名单已收窄；缺省 ⇒ 下游 interactive）
      priority: parseRequestPriority(request.priority),
      /** 上下文水位监测 → SSE context_state 事件桥接 */
      onProgress: (event) => {
        if (event.watermarkState) {
          writeFrame(
            `data: ${JSON.stringify({
              id: responseId,
              object: 'chat.completion.chunk',
              created,
              model,
              __pyapp_type: 'context_state',
              choices: [
                {
                  index: 0,
                  delta: { content: event.message },
                  finish_reason: null,
                },
              ],
              watermarkState: event.watermarkState,
            })}\n\n`
          );
        }
      },
    };

    const generator = coreAPI.chatStream(chatRequest);
    streamSpan?.addEvent('sse.generator.start');

    getEventNotificationService().on('tool:completed', onToolCompleted);
    getEventNotificationService().on(
      'project:auto_created',
      onAutoProjectCreated
    );

    let result = await generator.next();
    let streamUsage:
      | {
          inputTokens: number;
          outputTokens: number;
          totalTokens: number;
          estimatedCostUsd?: number;
          cacheReadInputTokens?: number;
          cacheCreationInputTokens?: number;
        }
      | undefined;
    let chunkFinishReason: string | undefined;
    // 2026-11-03 P1：主循环终止判定（随 done chunk 下发，前端当轮显示「为什么停下」）
    let chunkTerminationReason: string | undefined;

    while (!result.done) {
      // P1-2: 客户端断开时立即停止流式输出，避免后续 res.write() 抛出 EPIPE
      // 2026-11-18：宽限期 > 0 ⇒ 转入后台继续泵（帧只进 attach hub），不中止本轮
      if (res.destroyed || res.writableEnded) {
        if (detachCtl?.tryDetach('loop')) {
          // 已 detach：继续推进生成器（不写 res、不 abort）
        } else {
          logger.info('SSE 客户端已断开，停止流式输出', {
            sessionId: request.session_id,
          });
          // P2-10 修复：客户端断开时必须关闭 async generator + 中止底层 LLM 流，
          // 否则 streamMessage 的会话互斥锁（SimpleMutex）永不释放，
          // 后续同一会话请求会 SimpleMutex: acquire timeout after 30000ms。
          try {
            coreAPI.chatManager?.abortSessionStream(activeSessionId ?? '');
          } catch {
            // @ignore-catch — 中止操作本身不应抛出；即使失败也继续关闭生成器
          }
          await Promise.race([
            generator.return(undefined as never),
            new Promise<void>((r) => setTimeout(r, 5000)),
          ]);
          break;
        }
      }
      const chunk = result.value as ChatStreamChunk;
      // AB-25：用流内真实会话 ID 回填（chunk.sessionId 恒为 ChatManager 会话 ID）
      if (chunk.sessionId) activeSessionId = chunk.sessionId;

      if (chunk.type === 'done') {
        // 从 done chunk 捕获实际的 finishReason，替换后续硬编码
        if (chunk.finishReason) {
          chunkFinishReason = chunk.finishReason;
        }
        if (chunk.terminationReason) {
          chunkTerminationReason = chunk.terminationReason;
        }
        if (chunk.usage) {
          streamUsage = chunk.usage;
        }
      } else {
        // T3（2026-11-17）：帧构造**原样搬运**到 `chatStreamFrames.buildStreamChunkFrame`
        // （唯一实现；线格式逐字不变）。
        const frame = buildStreamChunkFrame(chunk, {
          id: responseId,
          created,
          model,
        });
        if (frame) {
          writeFrame(frame);
        }
      }

      result = await generator.next();
    }

    // 发送 usage 和 done（使用捕获的 finishReason 而非硬编码 'stop'）
    const finalFinishReason = chunkFinishReason || 'stop';
    // 2026-11-18：detached（宽限期内后台推进）不算"客户端断开"——尾部帧仍要进 attach hub，
    // 落盘与执行结算按正常收尾处理。
    if (!detachCtl?.isDetached() && (res.destroyed || res.writableEnded)) {
      getEventNotificationService().off('tool:completed', onToolCompleted);
      getEventNotificationService().off(
        'project:auto_created',
        onAutoProjectCreated
      );
      attachTerminalStatus = 'aborted';
      attachTerminationReason = 'client_disconnected';
      streamSpan?.setAttribute(
        'chat.termination_reason',
        'client_disconnected'
      );
      otel.endSpanSafe(streamSpan, SpanStatusCode.OK, 'client disconnected');
      // P0-2：客户端断开 ⇒ 结算执行（FAILED: client_disconnected）；未开启灰度 ⇒ no-op
      settleExecution(false, 'client_disconnected');
      return;
    }
    // T3（2026-11-17）：usage / done 帧写出**原样搬运**到 `writeStreamTail`
    // （字段与判定顺序逐字不变）。
    writeStreamTail({
      write: writeFrame,
      meta: { id: responseId, created, model },
      finishReason: finalFinishReason,
      usage: streamUsage,
      autoCreatedProjectMeta,
      terminationReason: chunkTerminationReason,
    });

    writeFrame('data: [DONE]\n\n');
    getEventNotificationService().off('tool:completed', onToolCompleted);
    getEventNotificationService().off(
      'project:auto_created',
      onAutoProjectCreated
    );
    logger.info('Stream chat completed', {
      model,
      sessionId: request.session_id,
    });
    streamSpan?.addEvent('sse.stream.completed', {
      finishReason: finalFinishReason,
      'usage.inputTokens': streamUsage?.inputTokens ?? 0,
      'usage.outputTokens': streamUsage?.outputTokens ?? 0,
    });
    // P2-1：终态原因显式落属性（如 `awaiting_approval`），不靠 finishReason 反推
    if (chunkTerminationReason) {
      streamSpan?.setAttribute(
        'chat.termination_reason',
        chunkTerminationReason
      );
    }
    otel.endSpanSafe(streamSpan, SpanStatusCode.OK);
    // P0-2：正常完成 ⇒ 结算执行（COMPLETED）；未开启灰度 ⇒ no-op
    settleExecution(true);
    if (!detachCtl?.isDetached() && !res.destroyed && !res.writableEnded)
      res.end();
  } catch (err) {
    attachTerminalStatus = 'error';
    attachTerminationReason =
      err instanceof Error ? err.message : 'chat_stream_error';
    // P0-2：异常 ⇒ 结算执行（FAILED）；未开启灰度 ⇒ no-op
    settleExecution(false, err instanceof Error ? err.message : 'unknown');
    getEventNotificationService().off('tool:completed', onToolCompleted);
    getEventNotificationService().off(
      'project:auto_created',
      onAutoProjectCreated
    );
    otel.recordError(
      streamSpan,
      err instanceof Error ? err : new Error(String(err))
    );
    otel.endSpanSafe(streamSpan, SpanStatusCode.ERROR, String(err));
    await handleError(err, {
      module: 'infra:http',
      action: 'chat_stream_request',
    });
    // P1-2: 若客户端已断开，不尝试写入（detached 例外：错误帧仍要进 attach hub）
    if (!detachCtl?.isDetached() && (res.destroyed || res.writableEnded))
      return;
    writeFrame(
      `data: ${JSON.stringify({
        id: responseId,
        object: 'chat.completion.chunk',
        created,
        model,
        __pyapp_type: 'error',
        __pyapp_error_code:
          err instanceof AppError && err.category
            ? `APP_${err.category.toUpperCase()}`
            : 'UNKNOWN',
        choices: [
          {
            index: 0,
            delta: {
              content: `Error: ${err instanceof Error ? err.message : 'Unknown error'}`,
            },
            finish_reason: 'error',
          },
        ],
      })}\n\n`
    );
    // #2783：异常终态不伪造 [DONE]；由 attach hub 发布 attach_end（error/aborted）
    if (!detachCtl?.isDetached() && !res.destroyed && !res.writableEnded)
      res.end();
  } finally {
    // 2026-11-18（attach）：宽限定时器与 run 收口——三条出口（正常 / 断开 / 异常）统一
    detachCtl?.finish();
    attachRun?.end({
      status: attachTerminalStatus,
      ...(attachTerminationReason
        ? { terminationReason: attachTerminationReason }
        : {}),
    });
  }
}

/**
 * GET /v1/sessions/:id/streaming — P1-5 会话流式状态查询
 * 前端幽灵块检测用：30s 无 chunk 时 ping 此端点确认任务是否仍在执行
 */
