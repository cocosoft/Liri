/**
 * 聊天请求/非流式处理 HTTP 处理器（P2 切片 58 / issue #1813 自 chat-handlers.ts 抽出）
 */
import type http from 'http';
import { randomUUID } from 'crypto';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import {
  handleError,
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import type { ChatRequest } from '@modules/runtime/api/CoreAPI';
import { DEFAULT_MODEL_SENTINEL } from '@openliri/infra/constants';
import { AUTONOMY_PERMISSION_CONFLICT } from '@openliri/infra/permission';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveWorkModeFromMetadata } from '@openliri/infra/utils/contracts/workMode';
import { resolvePlanArtifactFromMetadata } from '@openliri/infra/utils/contracts/planArtifact';
import {
  buildRequestMetadata,
  abortSessionOnClose,
  respond404IfSessionUnavailable,
  findAutonomyPermissionConflict,
  mapChatErrorResponse,
} from './chatHandlerSupport';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
} from './chatHandlerSupport';
import { handleStreamingChat } from './chatStreamingHandlers';

const logger = getLogger('http:chat');

/** #1618：读取会话 metadata（内存优先，回落持久化网关；无会话 id 返回 undefined） */
async function resolveChatSessionMetadata(
  sessionId: string | undefined
): Promise<Record<string, unknown> | undefined> {
  if (!sessionId) return undefined;
  const chatManager = getCoreAPI().chatManager as
    | {
        getSessions?: () => Array<{
          id: string;
          metadata?: Record<string, unknown>;
        }>;
        getSessionGateway?: () => {
          getSession: (id: string) => Promise<{
            metadata?: Record<string, unknown>;
          } | null>;
        } | null;
      }
    | undefined;
  let metadata =
    typeof chatManager?.getSessions === 'function'
      ? chatManager.getSessions().find((s) => s.id === sessionId)?.metadata
      : undefined;
  if (!metadata) {
    const gateway =
      typeof chatManager?.getSessionGateway === 'function'
        ? chatManager.getSessionGateway()
        : undefined;
    const stored = gateway ? await gateway.getSession(sessionId) : null;
    metadata = stored?.metadata;
  }
  return metadata;
}

export async function handleChatCompletions(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await ctx.readRequestBody(req);

  let request: ChatCompletionRequest;
  try {
    request = JSON.parse(body);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: 'Invalid JSON in request body',
          type: 'invalid_request_error',
        },
      })
    );
    return;
  }

  if (
    !request.messages ||
    !Array.isArray(request.messages) ||
    request.messages.length === 0
  ) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: 'messages field is required and must be a non-empty array',
          type: 'invalid_request_error',
        },
      })
    );
    return;
  }

  // 方案 C 修正（P2-4 会话上下文化）：不再设置全局 SandboxConfigBuilder.defaultWorkspacePath
  // （跨会话/并发污染源）。项目模块会话的工作区路径由 ChatManager 在工具执行上下文注入
  // （仅项目模块），普通对话不受影响，统一回退 process.cwd()。

  // 2026-10-04：`model` 允许按 `GET /v1/models` 的 `id`（DB UUID）传 —— 边界处解析为 modelId，
  // 否则 UUID 会被原样下发到供应商（实测 DeepSeek 400）。非 UUID 零行为变化。
  // 2026-12-06：解析实现已收敛到 `resolveModelIdentifier`（与审批续跑同一实现）。
  // 2026-12-27（P1-2 切片 7）：请求归一化经组合根门面取能力，service 不再动态跨层导入
  const chatRequestOps = await getCoreAPI().getChatRequestOps();
  const resolvedModel = await chatRequestOps.resolveModelIdentifier(
    request.model
  );
  request.model = resolvedModel.model ?? request.model;

  // work_mode 边界校验 + 语义应用（Spec: .trae/specs/plan-do-mode.md §5.3）
  // 纪律：外部输入非法则 fail loud（400 + ErrorTracker），禁止静默忽略。
  const {
    isWorkMode,
    applyWorkModeToSystemPrompt,
    isChatMode,
    resolveChatMode,
    isAutonomyMode,
  } = chatRequestOps;
  const workMode = request.work_mode;
  if (workMode !== undefined && !isWorkMode(workMode)) {
    const error = new AppError(
      `Invalid work_mode: ${JSON.stringify(workMode)} (expected "plan" | "do")`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'INVALID_WORK_MODE',
      { workMode }
    );
    await handleError(error, {
      module: 'http:chat',
      action: 'validateWorkMode',
    });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: error.message,
          type: 'invalid_request_error',
          code: 'INVALID_WORK_MODE',
        },
      })
    );
    return;
  }

  // plan → 追加规划要求（不产出最终交付物）；do / 缺省 → 原样透传（行为不变）
  // #1618：生效模式优先请求值，其次会话 metadata；计划产物带修订反馈时注入下一轮规划提示。
  const sessionMetadata = await resolveChatSessionMetadata(request.session_id);
  const effectiveWorkMode =
    workMode ??
    resolveWorkModeFromMetadata(sessionMetadata) ??
    undefined;
  const planArtifact = resolvePlanArtifactFromMetadata(sessionMetadata);
  request.system_prompt = applyWorkModeToSystemPrompt(
    request.system_prompt,
    effectiveWorkMode,
    planArtifact ? { planArtifact } : undefined
  );

  // P1（2026-11-04）：`chat_mode` 边界校验 —— 前端五个模式随消息下发（此前只活在组件 state）。
  // 同 work_mode 纪律：非法即 400 fail loud；缺省 ⇒ 不写会话 metadata（老客户端行为不变）。
  // 归一后的值经 `ChatRequest.metadata.chatMode` 下行，由会话生命周期落到 `metadata.chatMode`，
  // 供模型档位 / 工具集 / 轮次预算三处读取（唯一映射表见 `chat/chatModePolicy.ts`）。
  if (request.chat_mode !== undefined && !isChatMode(request.chat_mode)) {
    const error = new AppError(
      `Invalid chat_mode: ${JSON.stringify(request.chat_mode)} (expected "auto" | "deep" | "code" | "creative" | "research")`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'INVALID_CHAT_MODE',
      { chatMode: request.chat_mode }
    );
    await handleError(error, {
      module: 'http:chat',
      action: 'validateChatMode',
    });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: error.message,
          type: 'invalid_request_error',
          code: 'INVALID_CHAT_MODE',
        },
      })
    );
    return;
  }
  request.chat_mode =
    request.chat_mode === undefined
      ? undefined
      : resolveChatMode(request.chat_mode);

  // P1（2026-12-02）：研究模式**没有**普通聊天流实现 —— 它必须走独立端点
  // `POST /v1/research/start`（候选生成 + 对抗评审编排）。
  // 此前本端点把 `research` 当 `auto` 静默执行（MODE_POLICY.research 只是兜底），
  // 用户以为在跑研究、实际是普通问答且照常计费 ⇒ 边界处 fail loud，给出可行动文案。
  if (request.chat_mode === 'research') {
    const error = new AppError(
      'chat_mode "research" is not supported on /v1/chat/completions; call POST /v1/research/start instead',
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'RESEARCH_MODE_REQUIRES_ENDPOINT',
      { chatMode: request.chat_mode }
    );
    await handleError(error, {
      module: 'http:chat',
      action: 'rejectResearchMode',
    });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: error.message,
          type: 'invalid_request_error',
          code: 'RESEARCH_MODE_REQUIRES_ENDPOINT',
        },
      })
    );
    return;
  }

  // B1（2026-11-09）：`autonomy` 边界校验 —— 同 `work_mode` 纪律：非法即 400 fail loud；
  // 缺省 ⇒ 不写会话 metadata（老客户端行为不变）。归一值经 `ChatRequest.metadata.autonomy`
  // 下行，由会话生命周期落到 `metadata.autonomy`（B2 起被 demand 执行链读取）。
  if (request.autonomy !== undefined && !isAutonomyMode(request.autonomy)) {
    const error = new AppError(
      `Invalid autonomy: ${JSON.stringify(request.autonomy)} (expected "interactive" | "demand")`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.MEDIUM,
      'INVALID_AUTONOMY',
      { autonomy: request.autonomy }
    );
    await handleError(error, {
      module: 'http:chat',
      action: 'validateAutonomy',
    });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          message: error.message,
          type: 'invalid_request_error',
          code: 'INVALID_AUTONOMY',
        },
      })
    );
    return;
  }

  // 多租户 P3：跨身份 / 不存在的会话统一 404 —— 必须在分流到流式处理（写 SSE 头）之前判定
  if (await respond404IfSessionUnavailable(request.session_id, res)) return;

  // 2026-11-11：消息级 `autonomy` 的跨字段冲突校验 —— 与 PATCH /meta（`updateSessionMeta`）
  // 同一契约，同样必须在写 SSE 头之前 ⇒ 冲突时能正常回 400（而不是流开始后只能报错中断）。
  if (request.autonomy !== undefined && isAutonomyMode(request.autonomy)) {
    const conflict = await findAutonomyPermissionConflict(
      request.session_id,
      request.autonomy
    );
    if (conflict) {
      const error = new AppError(
        conflict,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        AUTONOMY_PERMISSION_CONFLICT,
        { sessionId: request.session_id, autonomy: request.autonomy }
      );
      await handleError(error, {
        module: 'http:chat',
        action: 'validateAutonomyPermission',
      });
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: error.message,
            type: 'invalid_request_error',
            code: AUTONOMY_PERMISSION_CONFLICT,
          },
        })
      );
      return;
    }
  }

  if (request.stream) {
    return handleStreamingChat(res, request);
  }
  return handleNormalChat(res, request);
}

// ── 内部处理函数 ──────────────────────────────────────────────────

/**
 * 处理普通（非流式）聊天完成请求
 */
export async function handleNormalChat(
  res: http.ServerResponse,
  request: ChatCompletionRequest
): Promise<void> {
  // 2026-11-09：非流式中途断开（页面刷新 / 请求中止）⇒ 中止本轮，让工具拿到真实
  // signal 后停下；正常完成时 `writableFinished=true` ⇒ 不误伤。`abortSessionOnClose`
  // 内部先看 `isSessionStreaming()`（本轮 controller 未登记时直接跳过，不会误中止计划）。
  res.on('close', () => {
    if (!res.writableFinished) abortSessionOnClose(request.session_id);
  });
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

  try {
    const coreAPI = getCoreAPI();
    const chatStartTime = Date.now();
    const chatRequest: ChatRequest = {
      content: userMessage.content,
      stream: false,
      sessionId: request.session_id,
      messageId: request.message_id,
      assistantMessageId: request.assistant_message_id,
      metadata: buildRequestMetadata(request),
      images: request.images,
      model: request.model,
      temperature: request.temperature,
      top_p: request.top_p,
      max_tokens: request.max_tokens,
      systemPrompt: request.system_prompt,
    };

    const response = await coreAPI.chat(chatRequest);
    const chatDurationMs = Date.now() - chatStartTime;

    // 检查是否需要用户交互
    if (
      response.finishReason === 'pending_interaction' &&
      response.pendingInteraction
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID().slice(0, 8)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: request.model || DEFAULT_MODEL_SENTINEL,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: response.content },
              finish_reason: 'pending_interaction',
            },
          ],
          pending_interaction: response.pendingInteraction,
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
      );
      return;
    }

    // 仅 LLM 调用真实失败（finishReason=error）才返回错误。
    // 思考型模型（如 deepseek-v4-flash）在 max_tokens 预算被思考耗尽时 content 为空，
    // 或响应仅为 tool_calls 时 content 也为空——此时并非错误，返回 200 空内容避免误报 500。
    if (response.finishReason === 'error') {
      // G-2/B：按**真实业务码**映射（限额 ⇒ 429 结构化可操作体；其余 ⇒ 既有 500，不回归）。
      const mapped = mapChatErrorResponse(response);
      logger.error('Chat 返回错误 finishReason=error', {
        model: request.model || DEFAULT_MODEL_SENTINEL,
        sessionId: request.session_id,
        durationMs: chatDurationMs,
        contentLength: response.content?.length ?? 0,
        errorCode: response.errorCode || 'UNKNOWN',
        status: mapped.status,
      });
      res.writeHead(mapped.status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(mapped.body));
      return;
    }

    // 排查 J-1.5：content 为空但 finishReason 非 error（思考耗尽/仅 tool_calls）——正常路径，非 500
    if (!response.content) {
      logger.info(
        'Chat 完成但 content 为空（非错误，思考耗尽或仅 tool_calls）',
        {
          model: request.model || DEFAULT_MODEL_SENTINEL,
          sessionId: request.session_id,
          finishReason: response.finishReason || 'stop',
          toolCallCount: response.toolCalls?.length ?? 0,
        }
      );
    }

    logger.info('Chat completed', {
      model: request.model || DEFAULT_MODEL_SENTINEL,
      durationMs: chatDurationMs,
      contentLength: response.content?.length ?? 0,
      sessionId: request.session_id,
      finishReason: response.finishReason || 'stop',
      toolCallCount: response.toolCalls?.length ?? 0,
    });

    const completionResponse: ChatCompletionResponse = {
      id: `chatcmpl-${randomUUID().slice(0, 8)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: request.model || DEFAULT_MODEL_SENTINEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: response.content },
          finish_reason: response.finishReason || 'stop',
        },
      ],
    };

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(completionResponse));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'chat_completion' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'AI 服务返回错误，请检查 API 密钥和模型配置',
    });
  }
}

/**
 * P0-2 / P36-b（T3，2026-11-17）：客户端流式入场的**执行记账 + 归属等待**。
 *
 * 从 `handleStreamingChat` 的 `try` 头部**原样搬出**（零行为变更）：
 * `CLIENT_STREAM_EXECUTION` 记账、`MESSAGE_OWNERSHIP` 归属判定、`queue` 判定的有界等待。
 *
 * 返回 `null` ⇒ 已按 409 `SESSION_BUSY` 回写响应，调用方直接收尾。
 */
