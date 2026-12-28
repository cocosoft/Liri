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
 * chat-handlers.ts — 聊天相关 HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { randomUUID } from 'crypto';
import type { HandlerCtx } from './handler-utils';
import { sendApiError } from './handler-utils';
import { tryParseJson } from './session-handlers-utils';
// N-45：会话级 yield 状态派生（同处 handlers 层，单向依赖，无环）
import { deriveYieldState } from './session-handlers';
// 等待态可见性（2026-09-27 Spec `wait-state-visibility.md` D1）：只读取本会话待触发唤醒
import { resolvePendingWake } from './sessionWaitFields';
import { getLogger } from '@openliri/infra/monitoring';
import {
  handleError,
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { parseRequestPriority } from '@modules/types/requestPriority';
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
// T3（2026-11-17）：SSE 数据帧的唯一构造点（从本文件的 switch / usage 收尾块原样搬出）
import { buildStreamChunkFrame, writeStreamTail } from './chatStreamFrames';
// 2026-11-18（Spec `.trae/specs/stream-attach.md`）：只读 attach 的帧旁路
import {
  ATTACH_HEARTBEAT_MS,
  ATTACH_SLOW_CLIENT_MAX_BUFFER,
  beginRun,
  hasAttachableRun,
  hasSubscribers,
  openAttach,
} from './streamAttachHub';
// 2026-11-18（Spec `.trae/specs/stream-attach-grace.md`）：断开后的「中止 / 后台继续」判定
import { createGracefulDetach } from './streamDisconnectGrace';
// 2026-11-11：消息级 `autonomy` 的跨字段冲突契约（与 PATCH /meta 同一判定，见 infra/permission）
import {
  AUTONOMY_PERMISSION_CONFLICT,
  resolveMessageAutonomyConflict,
} from '@openliri/infra/permission';
import { resolveWorkModeFromMetadata } from '@openliri/infra/utils/contracts/workMode';
import { resolvePlanArtifactFromMetadata } from '@openliri/infra/utils/contracts/planArtifact';
// P0-2（2026-10-10）：客户端流式路径接入 Execution 生命周期（`service → service` 合法；
// 见 `.trae/specs/client-stream-execution.md`）
// 状态机方案 阶段 2.2（2026-10-12）：SSE 兜底状态改走常量（唯一事实源 = `execution/types.ts`），
// 消除 `__pyapp_tool_status` 的 `'running'` 裸字面量（两处）。
import {
  getExecutionManager,
  // P36-b（2026-11-02）：消息归属判定（纯函数 + 宿主注入的持有者读取端口；
  // 灰度 `MESSAGE_OWNERSHIP` 默认关）。走 service 出口 ⇒ infrastructure 不反向 import chat。
  emitOwnershipDecision,
  getSessionOwner,
  resolveMessageOwnership,
  // P36-b-4（2026-11-02）：queue 判定的有界等待（与渠道路径同一实现）
  waitForOwnership,
  OWNERSHIP_POLL_MS,
  OWNERSHIP_WAIT_MS,
  type ExecutionLease,
} from '@openliri/service/execution';
import { feature, LOCAL_REQUEST_BASE_URL } from '@openliri/kernel';

const logger = getLogger('http:chat');

/**
 * 取事件通知服务（2026-10-01 D-201，chat 域取用面收敛）
 *
 * 原**静态**导入 app 层 `@modules/chat` 的 `eventNotificationService`
 * ⇒ `infrastructure -> app` 倒挂。改经 **CoreAPI 门面**（本仓既有的 sanctioned
 * `service -> app` 缝，同本文件的 `coreAPI.chatManager` / `chatStream()`）。
 *
 * 语义**零变更**：`ChatManager.getEventNotificationService()` 返回的就是
 * `EventNotificationService.getInstance()` 这一**模块级单例**（`ChatManager.ts:6632`）。
 */
function getEventNotificationService() {
  return getCoreAPI().getChatManager().getEventNotificationService();
}

// ── 模块级辅助函数 ────────────────────────────────────────────────

/** P1-2: 安全 flush — 检查客户端是否已断开，避免 EPIPE 错误和资源浪费 */
function safeFlush(r: http.ServerResponse): void {
  if (r.destroyed || r.writableEnded) return;
  try {
    (r as unknown as { flush: () => void }).flush?.();
  } catch {
    // 客户端已断开，静默忽略
  }
}

/**
 * SSE 响应头（流式聊天 `POST /v1/chat/completions` 与只读接入 `GET .../attach` 共用）。
 * 2026-11-18：原为 chat 流内联字面量，attach 需逐字一致 ⇒ 抽常量，避免两处漂移。
 */
const SSE_RESPONSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
  'Transfer-Encoding': 'chunked',
} as const;

/**
 * P1（2026-11-04）：请求体 ⇒ `ChatRequest.metadata` 的**唯一**构造点（流式 / 非流式共用）。
 *
 * 此前两处各自内联 `workspace_path` 三元表达式；新增 `chat_mode` 后若继续各写一份，
 * 必然漂移出"只有一条路径带上模式"的缺陷。缺省（无任一字段）⇒ `undefined`，与旧行为一致。
 */
function buildRequestMetadata(
  request: ChatCompletionRequest
): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {};
  if (request.workspace_path) metadata.workspacePath = request.workspace_path;
  // 已在入口归一（`resolveChatMode`）；缺省不传 ⇒ 会话保留原有档位
  if (request.chat_mode) metadata.chatMode = request.chat_mode;
  // B1（2026-11-09）：会话自主度（已在入口校验；缺省不传 ⇒ 会话保留原有自主度）
  if (request.autonomy) metadata.autonomy = request.autonomy;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * K4b（2026-09-06）：SSE close 统一出口——仅当会话仍处于流式中才中止会话流/计划。
 * 背景：res.on('close') 在响应正常写完（客户端读完即关闭连接）也会触发；此前 close
 * handler 无条件 abortSessionStream → abortSessionPlans 会把【正常完成】的活跃 PDL
 * 误中止（复测实证 pdca_mtoz2ed9：任务四步全部完成、goal checkpoint phase=completed，
 * 终态却被标 abort）。正常完成路径 _finalizeStreamMessage 已清理 AbortController →
 * isSessionStreaming()=false，据此区分"用户中断/stop"（真中止）与"正常收尾"（跳过）。
 */
function abortSessionOnClose(sessionId: string | undefined): void {
  if (!sessionId) return;
  try {
    const chatManager = getCoreAPI().chatManager;
    if (chatManager?.isSessionStreaming?.(sessionId)) {
      chatManager.abortSessionStream(sessionId);
    } else {
      logger.debug(
        'SSE close（非流式中/已正常收尾），跳过 abortSessionStream',
        {
          sessionId,
        }
      );
    }
  } catch (abortErr) {
    // @ignore-catch: coreAPI 可能尚未初始化（防御探测），abort 失败不处理
    logger.debug('客户端断开中止流失败（coreAPI 未就绪）', {
      sessionId,
      error: abortErr instanceof Error ? abortErr.message : String(abortErr),
    });
  }
}

// ── 类型定义 ──────────────────────────────────────────────────────

interface ChatCompletionRequest {
  model?: string;
  messages: Array<{ role: string; content: string }>;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stream?: boolean;
  session_id?: string;
  /** 前端写前落盘的用户消息 id（幂等去重用） */
  message_id?: string;
  /** 前端流式消息 id（P0 根治：后端 createAssistantMessage 复用，使 blocks 落盘命中） */
  assistant_message_id?: string;
  workspace_path?: string;
  images?: Array<{ path: string; url: string; filename: string; size: number }>;
  system_prompt?: string;
  /**
   * 工作模式（Spec: `.trae/specs/plan-do-mode.md` §5.1）
   *
   * 取值 `plan` | `do`；**非该取值即 400 fail loud**（此前该字段在后端无读取点，
   * 客户端发了也无人校验/消费，属"空投"）。缺省时行为与旧版完全一致。
   */
  work_mode?: string;
  /**
   * 会话模式（P1，2026-11-04）：`auto` | `deep` | `code` | `creative` | `research`。
   *
   * 前端「模式」下拉随消息下发（此前该值只存在于组件 state，后端零读取点）。
   * **非该取值即 400 fail loud**（同 `work_mode` 纪律）；缺省 ⇒ 不改会话已有档位。
   */
  chat_mode?: string;
  /**
   * B1（2026-11-09）：会话自主度 —— `interactive`（缺省）| `demand`（许愿式：只给目标，
   * 自动规划/执行/验收/交付）。
   *
   * **非该取值即 400 fail loud**（同 `work_mode` 纪律）；缺省 ⇒ 不改会话已有自主度。
   */
  autonomy?: string;
  /**
   * 请求优先级（P26-1 §9.1 透传，2026-10-07）
   *
   * **系统边界**：仅接受 `REQUEST_PRIORITIES` 成员（`interactive`/`background`）；
   * 非法或缺省 ⇒ 不显式声明（下游按 `DEFAULT_REQUEST_PRIORITY` 处理），**不报错**（保持旧行为）。
   */
  priority?: string;
  /**
   * P0-1（2026-08-26）：流中断续写载荷 —— 前端重试时携带已生成内容，后端从断点继续。
   * SESS-06（2026-12-20）：此前 HTTP 入参契约缺失该字段 ⇒ 请求体里的 `continue_from`
   * 在构造 `ChatRequest` 时被静默丢弃，续写形同虚设。
   */
  continue_from?: { content: string; messageId?: string };
}

interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: string; content: string | null };
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  pending_interaction?: unknown;
}

// ── 公共导出 ──────────────────────────────────────────────────────

/** 非流式 chat 失败时的**结构化**响应体（供调用方按码分流，Spec §5-D-1 B） */
export interface ChatErrorBody {
  error: {
    message: string;
    type: string;
    /** 真实业务码（非 `AppError` ⇒ 无码） */
    code?: string;
    /** 业务上下文（如预算超限的 `todayUsed` / `dailyLimit`） */
    context?: Record<string, unknown>;
    /** 放行入口（仅限额类）：告诉调用方"如何当场解决" */
    relief?: { method: 'POST'; path: string; kinds: string[] };
  };
}

/** 放行端点（与 `cost-channel-routes` 注册路径一致；D-b 三件套） */
const DAILY_BUDGET_RELIEF_PATH = '/v1/cost/daily-budget/relief';

/**
 * G-2/B（2026-10-11，Spec §5-D-1 B）：非流式 chat 失败的**响应映射**
 * （决策规则层，纯函数以便单测）。
 *
 * 撞限是**本机环境状态**而非服务故障（Spec §1.3）⇒ 不得再与"AI 服务错误"共用通用 500：
 * - `DAILY_BUDGET_EXCEEDED` ⇒ **429** + 结构化可操作体（真实码 + 上下文 + 放行三件套入口）；
 * - `MISSING_SESSION_ID` ⇒ **400**（客户端漏传 `session_id`，非服务端故障）；
 * - 其余（含无码）⇒ 保持既有 **500** 通用体（**不回归**；有业务码时附带 `code` 便于排查）。
 */
export function mapChatErrorResponse(input: {
  errorCode?: string;
  errorContext?: Record<string, unknown>;
  errorMessage?: string;
}): { status: number; body: ChatErrorBody } {
  if (input.errorCode === 'DAILY_BUDGET_EXCEEDED') {
    return {
      status: 429,
      body: {
        error: {
          message:
            '今日 Token 预算已用完：为避免超额，本次未调用模型。可临时提额 / 本次放行 / 今日解除后再试。',
          type: 'budget_exceeded',
          code: 'DAILY_BUDGET_EXCEEDED',
          ...(input.errorContext ? { context: input.errorContext } : {}),
          relief: {
            method: 'POST',
            path: DAILY_BUDGET_RELIEF_PATH,
            kinds: ['boost', 'waive-once', 'unlock-today'],
          },
        },
      },
    };
  }
  // 缺 `session_id` 属**客户端输入错误**（来源 `AppError.category = VALIDATION`，
  // 见 ChatOrchestrator.sendMessage）⇒ 400，不得与"AI 服务故障"共用 500。
  // 台账 2026-10-27 §10（实测：原实现回 500，把调用方参数问题误报为服务端故障）。
  if (input.errorCode === 'MISSING_SESSION_ID') {
    return {
      status: 400,
      body: {
        error: {
          message:
            'session_id is required: create a session first (POST /v1/sessions) and pass its id',
          type: 'invalid_request_error',
          code: 'MISSING_SESSION_ID',
        },
      },
    };
  }
  // BUG-08：供应商未就绪（凭据缺失/停用）必须回显**可操作文案**，
  // 否则用户只看到「AI 服务返回错误」而不知道去重填 API Key。
  const message =
    input.errorCode === 'AI_CRED_1001' && input.errorMessage?.trim()
      ? input.errorMessage
      : 'AI 服务返回错误，请检查 API 密钥和模型配置';
  return {
    status: 500,
    body: {
      error: {
        message,
        type: 'server_error',
        ...(input.errorCode ? { code: input.errorCode } : {}),
      },
    },
  };
}

/**
 * 多租户 P3：会话不可用（跨身份 / 不存在）⇒ **404**，与"不存在"同一响应（不泄露存在性）。
 *
 * - `session_id` 缺失 ⇒ 放行（保持既有"由下游创建新会话"的语义）；
 * - 本地身份也要**确实存在**（BUG-14：此前 `canUseSession()` 对本地身份恒 `true`，
 *   不存在的 id 会被下游静默建造成新会话并返回 200）；
 * - 聊天管理器未提供该能力（测试替身 / 早期启动）⇒ 放行，不把守卫变成硬依赖。
 *
 * ⚠️ 必须在写 SSE 头**之前**调用 —— 头一旦写出就无法再改成 404。
 */
async function respond404IfSessionUnavailable(
  sessionId: string | undefined,
  res: http.ServerResponse
): Promise<boolean> {
  if (!sessionId) return false;
  let canUse: boolean | undefined;
  try {
    canUse = await getCoreAPI().chatManager?.canUseSession?.(sessionId);
  } catch (e) {
    // 组合根未注入 / 聊天管理器不可用（单测替身、早期启动）⇒ 放行，不把守卫变成硬依赖
    logger.debug('会话可用性守卫不可用，放行', {
      sessionId,
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
  if (canUse !== false) return false;

  logger.info('会话不可用（跨身份或不存在），返回 404', { sessionId });
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: { message: 'Session not found', type: 'not_found_error' },
    })
  );
  return true;
}

/**
 * 2026-11-11：消息级 `autonomy` 的跨字段冲突判定（与 `updateSessionMeta` 写入口同一契约）。
 *
 * 只判定「**本次请求真的会改出**冲突」：
 * - 请求值与会话现值相同 ⇒ `_applyRequestAutonomy` 本就不会写库 ⇒ 冲突不是本次请求
 *   造成的（历史脏组合仍可继续发消息，不把会话锁死）；
 * - 会话未载入内存 ⇒ 读持久层 metadata —— 仅当请求带 `autonomy` 时发生，普通聊天零成本。
 *
 * @returns 冲突文案（HTTP 400 的 `error.message`）；无冲突返回 `null`
 */
async function resolveChatSessionMetadata(
  sessionId: string | undefined
): Promise<Record<string, unknown> | undefined> {
  if (!sessionId) return undefined;
  const chatManager = getCoreAPI().chatManager;
  let metadata = chatManager.getSessions().find((s) => s.id === sessionId)
    ?.metadata as Record<string, unknown> | undefined;
  if (!metadata) {
    const gateway = chatManager.getSessionGateway();
    const stored = gateway ? await gateway.getSession(sessionId) : null;
    metadata = stored?.metadata as Record<string, unknown> | undefined;
  }
  return metadata;
}

async function findAutonomyPermissionConflict(
  sessionId: string | undefined,
  nextAutonomy: 'interactive' | 'demand'
): Promise<string | null> {
  if (!sessionId) return null;
  const metadata = await resolveChatSessionMetadata(sessionId);
  // 同值 / 合法组合的判定全部收敛在契约函数里（不在此重复实现口径）
  return resolveMessageAutonomyConflict({
    currentAutonomy: metadata?.autonomy,
    currentPermissionMode: metadata?.permission_mode,
    nextAutonomy,
  });
}

/**
 * POST /v1/chat/completions — 聊天完成请求（流式/非流式分发）
 */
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
  const { resolveModelIdentifier } =
    await import('@modules/ai/models/resolveModelIdentifier');
  const resolvedModel = await resolveModelIdentifier(request.model);
  request.model = resolvedModel.model ?? request.model;

  // work_mode 边界校验 + 语义应用（Spec: .trae/specs/plan-do-mode.md §5.3）
  // 纪律：外部输入非法则 fail loud（400 + ErrorTracker），禁止静默忽略。
  // chat 归属 app 层、本文件属 service 层 ⇒ 按本文件既有 `await import('@modules/ai')`
  // 模式动态导入，避免 service -> app 静态倒挂。
  const {
    isWorkMode,
    applyWorkModeToSystemPrompt,
    isChatMode,
    resolveChatMode,
    isAutonomyMode,
  } = await import('@modules/chat');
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
async function handleNormalChat(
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
async function acquireStreamExecution(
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
async function handleStreamingChat(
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

  /**
   * 2026-11-18（Spec `.trae/specs/stream-attach-grace.md` §3）：**泵与 HTTP 响应解耦**。
   *
   * - 未 detached：写 `res` + flush（旁路帧始终 publish 给 attach hub）；
   * - detached：只 publish，不碰已关闭的 res，循环**继续**推进生成器；
   * - `graceMs=0`（默认）：永远不会进入 detached，断开即中止（既有语义）。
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
    writeFrame('data: [DONE]\n\n');
    if (!detachCtl?.isDetached() && !res.destroyed && !res.writableEnded)
      res.end();
  } finally {
    // 2026-11-18（attach）：宽限定时器与 run 收口——三条出口（正常 / 断开 / 异常）统一
    detachCtl?.finish();
    attachRun?.end();
  }
}

/**
 * GET /v1/sessions/:id/streaming — P1-5 会话流式状态查询
 * 前端幽灵块检测用：30s 无 chunk 时 ping 此端点确认任务是否仍在执行
 */
export async function handleSessionStreamingStatus(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    // SESS-12（2026-12-20）：存在性与归属校验（与 /chat/completions、/resume 同口径）
    if (await respond404IfSessionUnavailable(sessionId, res)) return;
    const coreAPI = getCoreAPI();
    const streaming =
      coreAPI.chatManager?.isSessionStreaming(sessionId) ?? false;
    // N-45：会话级 yield 状态（读时派生）——
    // `'waiting'` = 本轮已让出、仍在等子任务结算；`'unresolved'` = 已让出但未能自动恢复。
    // 前端据此在会话级提示条上给出准确状态（消息级承载已被 store 丢弃，见台账 N-48）。
    const yieldState = await deriveYieldState(sessionId);
    // 等待态可见性（2026-09-27）：自唤醒类长等待（sleep_for 等）—— 见 resolvePendingWake 注释。
    const pendingWake = await resolvePendingWake(sessionId);
    /**
     * 2026-12-02：会话**持久化状态**（`DataSessionStatus`）同源下发。
     *
     * 浮动栏的「等待审批」原由前端消息派生（`hasPendingApproval(messages)`），与侧栏
     * `requires_action` 徽标是两套判据；改由本字段作为唯一来源（消息加载时序不再影响徽标）。
     * 直读持久层而非内存态：与列表接口同口径（内存态对 `error` 曾无映射）。
     */
    const sessionStatus = (
      await coreAPI.chatManager?.getSessionGateway().getSession(sessionId)
    )?.status;
    /**
     * 2026-12-02（B4）：本会话是否有**可 attach 的 run**。
     *
     * `streaming`（`chatManager` 有 abortController）≠ "可接入"：审批后续跑由服务端
     * 内部 `resumeStream()` 启动，不经 HTTP 流的 `beginRun` ⇒ attach 必 404。
     * 前端只在该字段为 true 时才显示「接入」，避免给出注定失败的动作。
     */
    const attachable = hasAttachableRun(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        sessionId,
        streaming,
        attachable,
        ...(yieldState ? { yieldState } : {}),
        ...(pendingWake ? { pendingWake } : {}),
        ...(sessionStatus ? { sessionStatus } : {}),
      })
    );
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_streaming_status',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * POST /v1/sessions/:id/stop — 停止该会话正在进行的回复（2026-12-02，B4）
 *
 * 与前端「停止」的区别：本地停止只 abort 当前页面的 SSE 读端；本端点直接中止
 * **后端**该会话的流 —— 包括审批后由服务端内部 `resumeStream()` 启动的续跑
 * （这类运行对本页只是 `remoteStreaming`，没有本地 controller 可 abort，
 * 此前用户无法从界面结束）。
 *
 * 幂等：没有在跑的流 ⇒ 200 `{ stopped: false }`（不报 404，前端可安全重试）。
 */
export async function handleStopSessionStream(
  _ctx: HandlerCtx,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    // SESS-12（2026-12-20）：存在性与归属校验（与 /chat/completions、/resume 同口径）
    if (await respond404IfSessionUnavailable(sessionId, res)) return;
    const chatManager = getCoreAPI().chatManager;
    const streaming = chatManager?.isSessionStreaming(sessionId) ?? false;
    // 2026-12-05（事故 session_mxa7h10r0a91d1ba17）：**无条件**调用。
    // 上一版仅在 `streaming=true` 时调用，导致「流已结束、但编排计划仍在跑」时
    // 停止接口返回 stopped=false 且 `abortSessionPlans` 不执行 ⇒ 失控计划继续消耗预算。
    // `abortSessionStream` 内部先 `abortSessionPlans`（无活跃计划时是 no-op），对显式停止是正确语义；
    // 注意与 SSE `res.on('close')` 的 `abortSessionOnClose` 区分：那里必须保留 streaming 判据，
    // 否则会把正常完成的 PDL 误中止。
    chatManager?.abortSessionStream(sessionId);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ sessionId, stopped: streaming }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'session_stop_stream',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * GET /v1/sessions/:id/attach?from_seq=N[&run_id=…] — 只读接入正在输出的这一轮
 *
 * Spec：`.trae/specs/stream-attach.md` §4（契约）/ §5.3（实现点）。
 *
 * 与主链路的唯一区别：attach **只写自己的 res**，绝不调用 `abortSessionStream` ——
 * 订阅端断开只是少了一个观察者，不得中止本轮（验收项 4）。
 */
export async function handleAttachStream(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  // SESS-12（2026-12-20）：存在性与归属校验（防跨身份 attach 他人流 / 不存在 id 返回 200）
  if (await respond404IfSessionUnavailable(sessionId, res)) return;
  const query = new URL(req.url || '/', LOCAL_REQUEST_BASE_URL);
  const rawFromSeq = query.searchParams.get('from_seq');
  const fromSeq =
    rawFromSeq === null || rawFromSeq.trim() === '' ? 0 : Number(rawFromSeq);
  if (!Number.isInteger(fromSeq) || fromSeq < 0) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'invalid_from_seq',
          message: 'from_seq 必须是非负整数',
        },
      })
    );
    return;
  }

  const opened = openAttach(
    sessionId,
    fromSeq,
    query.searchParams.get('run_id') ?? undefined
  );
  if (!opened.ok) {
    res.writeHead(opened.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(opened.body));
    return;
  }

  res.writeHead(200, SSE_RESPONSE_HEADERS);
  if (res.socket) res.socket.setNoDelay(true);

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  // P2-5（2026-12-20）：记录关闭事实 —— 回放阶段客户端断开时不再登记死订阅/心跳
  let closed = false;
  const writeRaw = (chunk: string): void => {
    if (res.destroyed || res.writableEnded) return;
    res.write(chunk);
    safeFlush(res);
  };
  const finish = (): void => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    if (!res.writableEnded) res.end();
  };
  res.on('close', () => {
    closed = true;
    unsubscribe?.();
    unsubscribe = undefined;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
  });

  const { snapshot } = opened;
  writeRaw(snapshot.metaFrame);
  snapshot.replay.forEach((frame, i) => {
    writeRaw(`id: ${snapshot.fromSeq + i}\n${frame}`);
  });

  // 本轮已结束（保留期内）：回放已含尾部帧，回放完即关闭；无 `[DONE]` 表示本轮非正常收尾，
  // 客户端沿用既有判定（缺 `[DONE]` ⇒ 异常结束），这里不伪造终止帧。
  if (snapshot.ended) {
    finish();
    return;
  }
  // P2-5：回放期间已断开 ⇒ 不登记订阅，避免占用 ATTACH_MAX_SUBSCRIBERS 配额
  if (closed || res.destroyed || res.writableEnded) return;

  unsubscribe = opened.addSink({
    write(seq, frame) {
      if (res.destroyed || res.writableEnded) return false;
      // 慢订阅端（积压超限）⇒ 断开该订阅，由客户端凭最后 id 重连；绝不拖慢主链路
      if (res.writableLength > ATTACH_SLOW_CLIENT_MAX_BUFFER) return false;
      res.write(`id: ${seq}\n${frame}`);
      safeFlush(res);
      return true;
    },
    close() {
      finish();
    },
  });
  // addSink 同步返回；极端竞态下若期间已关闭则立即退订
  if (closed || res.destroyed || res.writableEnded) {
    unsubscribe();
    unsubscribe = undefined;
    return;
  }

  heartbeat = setInterval(
    () => writeRaw(': heartbeat\n\n'),
    ATTACH_HEARTBEAT_MS
  );
  (heartbeat as unknown as { unref?: () => void }).unref?.();
  logger.debug('attach 已接入', {
    sessionId,
    runId: snapshot.runId,
    fromSeq,
    nextSeq: snapshot.nextSeq,
    replayCount: snapshot.replay.length,
  });
}

/**
 * GET /v1/sessions/:id/checkpoints/latest — P2-1 获取最新检查点
 * 断线重连时前端用此端点恢复任务状态
 */
export async function handleLatestCheckpoint(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sessionId: string
): Promise<void> {
  try {
    const coreAPI = getCoreAPI();
    const checkpoint =
      await coreAPI.chatManager?.getLatestCheckpoint(sessionId);
    // A1 修复（预算挂起可见性）：挂起检查点在**轮首撞限、尚未完成任何工具**时是**空消息快照**
    // （真实载荷在 `metadata.budgetSuspend` / `pendingToolCalls`）。原判据仅看「messages 非空」
    // ⇒ 会把一个真实挂起误报为 `checkpointAvailable:false`（真实 E2E 实证，spec §6.5 查询面缺口）。
    // 判据在**端点侧**区分：带 `budgetSuspend` 标记者即使消息为空也如实可见；
    // `StreamingAutoCheckpoint.restore()` 的「可续跑」过滤键（`STREAMING_CHECKPOINT_META_KEY`）**不变**（二者判据不同）。
    const meta = checkpoint?.metadata as unknown as
      | Record<string, unknown>
      | undefined;
    const isBudgetSuspend = meta?.['budgetSuspend'] != null;
    const hasMessages = !!(
      checkpoint &&
      checkpoint.messages &&
      checkpoint.messages.length > 0
    );
    if (checkpoint && (hasMessages || isBudgetSuspend)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          sessionId,
          checkpointAvailable: true,
          checkpointId: checkpoint.id,
          // A1：如实暴露 label（挂起检查点 = 'budget_suspend'）
          label: checkpoint.label,
          messages: checkpoint.messages,
          // P1 修复：回传 metadata（含 abortRecovery 标记），此前缺失导致前端
          // checkAbortRecoveryImpl 读 data.metadata 恒为 undefined，恢复提示永不弹出
          metadata: checkpoint.metadata,
        })
      );
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({ sessionId, checkpointAvailable: false, messages: [] })
      );
    }
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'latest_checkpoint',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  }
}

/**
 * 序列化 resumeStream 的 chunk 为 SSE JSON 载荷（与主链路共用 `buildStreamChunkFrame`）。
 * P2（2026-12-20）：此前本函数自带一份 switch，漏掉 question/todo/execution_phase/
 * doc_workflow/deliverable 等帧 ⇒ resume 路径丢帧；现委托唯一帧构造点，线格式与主链路一致。
 * @returns JSON 字符串；无法序列化的 chunk 返回 null（调用方跳过）
 */
function serializeResumeChunk(chunk: string | ChatStreamChunk): string | null {
  const normalized: ChatStreamChunk =
    typeof chunk === 'string'
      ? { type: 'text', content: chunk, sessionId: '' }
      : chunk.type === 'error' && !chunk.content
        ? { ...chunk, content: 'Unknown error' }
        : chunk;
  const frame = buildStreamChunkFrame(normalized, {
    id: 'resume',
    created: Math.floor(Date.now() / 1000),
    model: '',
  });
  if (!frame) return null;
  return frame.slice('data: '.length).replace(/\n\n$/, '');
}

/**
 * POST /v1/sessions/:id/resume — P2-1 从检查点恢复 SSE 流
 * 前端重连时调用，重建 SSE 流从断点继续执行工具循环
 */
export async function handleResumeChat(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const body = await ctx.readRequestBody(req);
  let request: { session_id?: string; checkpoint_id?: string };
  try {
    request = JSON.parse(body);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
    return;
  }

  const sessionId = request.session_id;
  const checkpointId = request.checkpoint_id;
  if (!sessionId || !checkpointId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: 'session_id and checkpoint_id are required' },
      })
    );
    return;
  }

  // 多租户 P3：恢复流同样先判会话可用性（SSE 头一旦写出就无法再改 404）
  if (await respond404IfSessionUnavailable(sessionId, res)) return;

  // SSE 头（与 handleStreamingChat 一致）
  res.writeHead(200, SSE_RESPONSE_HEADERS);

  // 2026-11-18（Spec `.trae/specs/stream-attach.md` §12 限制 1 的收口）：
  // 续跑流同样接入只读 attach —— 否则「断线 → 续跑」产生的这一轮对 attach 恒 404。
  // runId 用独立前缀，避免与 `/v1/chat/completions` 的 `chatcmpl-*` 混淆。
  const attachRun = beginRun(sessionId, `resume-${randomUUID().slice(0, 8)}`);

  // 2026-11-18（Spec `.trae/specs/stream-attach-grace.md` §11.2 的 P2）：续跑流同样支持
  // "断开后在宽限期内后台继续"——与主链路共用同一个控制器（判定口径不得分叉）。
  const detachCtl = createGracefulDetach({
    graceMs: CLIENT_DISCONNECT_GRACE_MS,
    sessionId,
    onAbort: () => abortSessionOnClose(sessionId),
    hasSubscribers,
  });

  const writeFrame = (frame: string): void => {
    attachRun.publish(frame);
    if (detachCtl.isDetached() || res.destroyed || res.writableEnded) return;
    res.write(frame);
    safeFlush(res);
  };

  // K4b（2026-09-06）：仅流式中才中止（正常收尾的 close 不误伤后台 PDL）
  // 2026-11-18：宽限期 > 0 时改为"进入后台"，中止由宽限定时器兜底
  res.on('close', () => {
    if (detachCtl.tryDetach('close')) return;
    abortSessionOnClose(sessionId);
  });

  let streamHadError = false;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  try {
    const coreAPI = getCoreAPI();
    const generator = coreAPI.chatManager!.resumeStream(
      sessionId,
      checkpointId
    );

    // P2：resume 长工具等待期间发送保活心跳（与主链路每 15s 一致），
    // 避免前端把长 TTFB/工具执行误判为空闲超时。
    keepalive = setInterval(() => {
      if (detachCtl.isDetached() || res.destroyed || res.writableEnded) return;
      try {
        res.write(': heartbeat\n\n');
        safeFlush(res);
      } catch {
        // @ignore-catch — 心跳写失败停止保活，不阻断主流程
        if (keepalive) clearInterval(keepalive);
        keepalive = undefined;
      }
    }, 15_000);
    keepalive.unref?.();

    let result = await generator.next();
    while (!result.done) {
      if (res.destroyed || res.writableEnded) {
        // 宽限期内转入后台继续泵；grace=0 时保持既有"断开即停"
        if (!detachCtl.tryDetach('loop')) break;
      }

      const value = result.value as string | ChatStreamChunk;
      if (typeof value !== 'string' && value.type === 'error') {
        streamHadError = true;
      }
      // P1 修复：统一 OpenAI 兼容包装（此前对象 chunk 平铺发送，前端解析丢失内容）
      const data = serializeResumeChunk(value);
      if (data !== null) {
        writeFrame(`data: ${data}\n\n`);
      }
      result = await generator.next();
    }

    // P2：异常收尾（已发出 error 帧）不得无条件补 [DONE] 伪装正常完成
    if (
      !streamHadError &&
      (detachCtl.isDetached() || (!res.destroyed && !res.writableEnded))
    ) {
      writeFrame('data: [DONE]\n\n');
    }
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'resume_chat' });
    if (detachCtl.isDetached() || (!res.destroyed && !res.writableEnded)) {
      writeFrame(
        `data: ${JSON.stringify({ __pyapp_type: 'error', content: '恢复失败' })}\n\n`
      );
    }
  } finally {
    // 三条出口（正常 / 异常 / 客户端断开）统一收口本轮
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = undefined;
    }
    detachCtl.finish();
    attachRun.end();
    if (!detachCtl.isDetached() && !res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
}

/**
 * POST /v1/chat/question-answer — 用户回答 AI 提问
 */
export async function handleQuestionAnswer(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'Invalid JSON body',
      });
      return;
    }
    const { questionId, answers, sessionId } = data;

    // 残余项 3（2026-08-26）：校验加强——questionId 必须为非空字符串，
    // answers 必须为非空字符串数组（原仅 Array.isArray，字符串/对象可绕过）
    const validAnswers =
      Array.isArray(answers) &&
      answers.length > 0 &&
      answers.every((a) => typeof a === 'string' && a.trim().length > 0);
    if (typeof questionId !== 'string' || !questionId.trim() || !validAnswers) {
      sendApiError(res, {
        status: 400,
        code: 'bad_request',
        message: 'questionId 和 answers（非空字符串数组）为必填项',
      });
      return;
    }

    const coreAPI = getCoreAPI();

    // P0-1: 传 sessionId 精确定位，多会话并行不串扰
    // 问题二-1（2026-08-26）：await 落盘强一致——落盘失败上抛 → 500，
    // 前端显示"保存失败"可重试，杜绝"显示成功但刷新后回答消失"
    const resolved = await coreAPI.resolveInteraction(
      questionId,
      answers as string[],
      sessionId as string | undefined
    );
    if (resolved) {
      // K6 修复（2026-09-06）：不再返回 content 占位确认文案。
      // 此前返回 "已收到您的回答，正在继续处理…" 会被前端 QuestionBlock → ChatMessage
      // 的 onQuestionResponse 链 addMessage 成常驻 assistant 消息（该链为"非流式最终
      // 内容"设计）；流式场景 reactToolLoop 会继续产出真实回复，占位句被误当最终回复
      // → UI 一直显示该条且每次提问叠加一条（K6，UI 走查发现）。
      // 前端已由 QuestionBlock 内部置 submitted 态（BUG-11 清 hasPendingQuestion），
      // 无需额外确认文案。
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // 未命中（第五十二次清理：非流式 continueInteraction 已删除，统一走流式 promise 恢复）
    // 2026-12-12（P2 剩余批次）：原载荷带 `resolved:false` —— 与 404 语义重复，前端只判状态码
    sendApiError(res, {
      status: 404,
      code: 'interaction_not_found',
      message: '未找到匹配的待处理交互',
    });
  } catch (err) {
    ctx.sendError(res, err);
  }
}

/**
 * GET /v1/settings/data-directory — 获取数据目录信息
 */
export async function handleGetDataDirectory(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const {
      resolvePyappHome,
      resolveBuiltinPyappHome,
      getUserDataDirOverride,
      arePathsEqual,
    } = await import('@openliri/infra/environment');

    const currentDir = resolvePyappHome();
    const configuredDir = getUserDataDirOverride();
    // P3（2026-12-05）：用纯函数计算"启动默认目录"，不再临时清空/恢复 override
    // （全局可变状态的同步窗口虽无 await，但属不必要的共享状态读写）。
    const defaultDir = resolveBuiltinPyappHome();
    // `main.ts`/`pyapp.ts` 在用户**未设置**时也会写 LIRI_HOME ⇒ 与内置默认一致时
    // 不算"外部覆盖"，否则设置页会恒显黄色提示（误导）。
    const builtinDir = resolveBuiltinPyappHome({} as NodeJS.ProcessEnv);

    // 读取环境变量，判断是否有外部覆盖
    const envLiriHomeRaw = process.env['LIRI_HOME']?.trim() || null;
    const envLiriHome =
      envLiriHomeRaw && !arePathsEqual(envLiriHomeRaw, builtinDir)
        ? envLiriHomeRaw
        : null;
    const envLiriDataDir = process.env['LIRI_DATA_DIR']?.trim() || null;

    // P3（2026-12-05）：`?stats=1` ⇒ 预估迁移体积/文件数（设置页勾选"迁移现有数据"时按需请求，
    // 避免每次打开设置页都遍历大目录）。
    let dataStats:
      | import('@openliri/infra/environment/directoryStats').DirectoryStats
      | null = null;
    // 2026-12-06：直接解析 query string，避免用 URL 拼接 dummy base 引入 host 字面量
    // （`lint:endpoints` 对 localhost/127.0.0.1 有棘轮；这里只关心 `?stats=1`）。
    const statsParam = new URLSearchParams(
      (req.url ?? '').split('?')[1] ?? ''
    ).get('stats');
    if (statsParam === '1') {
      // 启动面隔离：体积统计只在按需请求时加载（不进 environment/index 的 eager 图）
      const { summarizeDirectory } =
        await import('@openliri/infra/environment/directoryStats');
      dataStats = await summarizeDirectory(currentDir);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        currentDirectory: currentDir,
        configuredDirectory: configuredDir || null,
        defaultDirectory: defaultDir,
        envLiriHome,
        envLiriDataDir,
        dataStats,
      })
    );
  } catch (error) {
    await handleError(error, {
      module: 'infra:handler:chat',
      action: 'get_data_directory',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: String(error),
    });
  }
}
