/**
 * 聊天请求共享辅助与类型（P2 切片 58 / issue #1813 自 chat-handlers.ts 抽出）
 */
import type http from 'http';
import { getLogger } from '@openliri/infra/monitoring';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import { resolveMessageAutonomyConflict } from '@openliri/infra/permission';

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
export function getEventNotificationService() {
  return getCoreAPI().getChatManager().getEventNotificationService();
}

// ── 模块级辅助函数 ────────────────────────────────────────────────

/** P1-2: 安全 flush — 检查客户端是否已断开，避免 EPIPE 错误和资源浪费 */
export function safeFlush(r: http.ServerResponse): void {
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
export const SSE_RESPONSE_HEADERS = {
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
export function buildRequestMetadata(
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
export function abortSessionOnClose(sessionId: string | undefined): void {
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

export interface ChatCompletionRequest {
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

export interface ChatCompletionResponse {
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
export async function respond404IfSessionUnavailable(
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
export async function findAutonomyPermissionConflict(
  sessionId: string | undefined,
  nextAutonomy: 'interactive' | 'demand'
): Promise<string | null> {
  if (!sessionId) return null;
  const chatManager = getCoreAPI().chatManager;
  let metadata = chatManager.getSessions().find((s) => s.id === sessionId)
    ?.metadata as Record<string, unknown> | undefined;
  if (!metadata) {
    const gateway = chatManager.getSessionGateway();
    const stored = gateway ? await gateway.getSession(sessionId) : null;
    metadata = stored?.metadata as Record<string, unknown> | undefined;
  }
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
