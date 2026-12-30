/**
 * CoreAPI 公开 DTO / 事件类型（P2 切片 15 / issue #1549 自 CoreAPI.ts 抽出）
 */
import type { RequestPriority } from '@shared/types/request-priority';
import type { WorkspaceStatus } from '@openliri/infra/utils/toolContract/workspaceRoots';

/** 进度事件，用于通知调用方当前 AI 处理阶段 */
export interface ProgressEvent {
  /** 处理阶段 */
  stage: 'analyzing' | 'tool_executing' | 'generating' | 'completed';
  /** 人类可读的描述 */
  message: string;
  /** 工具名称（仅在 tool_executing 阶段存在） */
  toolName?: string;
  /** 上下文水位状态（当 stage='generating' 且水位非 normal 时存在） */
  watermarkState?: {
    currentTokens: number;
    contextLimit: number;
    ratio: number;
    severity: 'normal' | 'warn' | 'compact';
  };
}

/** 聊天请求 */
export interface ChatRequest {
  content: string;
  sessionId?: string;
  /** 前端写前落盘的用户消息 id（幂等去重用） */
  messageId?: string;
  /** 前端流式消息 id（P0 根治：后端 createAssistantMessage 复用，使 blocks 落盘命中） */
  assistantMessageId?: string;
  stream?: boolean;
  metadata?: Record<string, unknown>;
  /** 用户消息附带的图片信息 */
  images?: Array<{ path: string; url: string; filename: string; size: number }>;
  /** 进度回调，用于在非流式路径中获取 AI 处理阶段信息 */
  onProgress?: (event: ProgressEvent) => void;
  /** 前端指定的模型名（用户在状态栏/侧边栏选择的模型）。
   *  设置后优先于 SmartRouter/ModelRouter 的自动决策。 */
  model?: string;
  /** LLM 温度参数 (0-2)，控制输出随机性 */
  temperature?: number;
  /** LLM top_p 参数 (0-1)，核采样阈值 */
  top_p?: number;
  /** 最大输出 token 数 */
  max_tokens?: number;
  /** 自定义系统提示词（覆盖默认） */
  systemPrompt?: string;
  /**
   * 运行时补充系统提示（**追加**在基础提示之后、按请求注入、不缓存）
   *
   * 2026-10-17：渠道入站注入「投递契约」（附件由通道侧自动投递；模型不得臆断发送状态）。
   */
  runtimeSystemNote?: string;
  /** P0-1（2026-08-26）：流中断续写——携带已生成内容，请求从断点继续而非从头重发 */
  continue_from?: { content: string; messageId?: string };
  /**
   * 请求优先级（P26-1 §9.1 透传，2026-10-07）
   *
   * 缺省（`undefined`）⇒ 下游 `resourceGovernor` 按 `DEFAULT_REQUEST_PRIORITY`（`interactive`）处理。
   * 渠道/定时/后台入口应显式传 `'background'`；前端人工对话不传（即 `interactive`）。
   */
  priority?: RequestPriority;
  /**
   * 执行标识（PR1，2026-10-09；`@openliri/service/execution`）
   *
   * 由调用方（如渠道 `messageRouter`）在 `ExecutionManager.acquire()` 后注入，
   * 用于把一次 Agent 运行与 Execution 生命周期关联（ownership / generation fencing）。
   */
  executionId?: string;
  /**
   * 取消信号（PR1 契约外显，2026-10-09）
   *
   * ⚠️ **生产者属 PR2**：PR1 仅外显契约；PR2 起由 Router/入口注入并在
   * `Router → Agent → ToolRunner → Bash/HTTP/MCP` 端到端贯通（复用既有内部
   * `ChatManager.streamAbortController.signal` 链路）。
   */
  signal?: AbortSignal;
}

/** 聊天响应 */
export interface ChatResponse {
  content: string;
  sessionId: string;
  messageId?: string;
  toolCalls?: ToolCallSpec[];
  finishReason?: string;
  /** 非流式路径中，当工具需要用户交互时，返回待处理的提问数据 */
  pendingInteraction?: QuestionData;
  /**
   * 业务错误码（仅 `finishReason === 'error'` 时可能非空）
   *
   * G-2/B（2026-10-11，Spec `daily-budget-over-limit-ux.md` §5-A/§5-D-1）：非流式路径原先把
   * 业务异常一概吞成通用 500 ⇒ 上层无法按码分流。现把 `AppError.code` **原样**带回
   * （与流式 `resolveStreamErrorCode` 同判据），使 HTTP 面能给出**结构化可操作响应**
   * （如 `DAILY_BUDGET_EXCEEDED` → 429 + 放行入口）。
   */
  errorCode?: string;
  /** 业务错误上下文（如预算超限的 `todayUsed` / `dailyLimit`），供上层构造可操作响应 */
  errorContext?: Record<string, unknown>;
  /**
   * 业务错误的**可读文案**（仅 `finishReason === 'error'` 且携带 `AppError` 时非空）
   *
   * 用于让 HTTP 面直接回显可操作提示（如"供应商「智谱AI」的 API Key 未配置…"），
   * 而不是统一收口成「AI 服务返回错误」。
   */
  errorMessage?: string;
}

// 2026-12-01（packages 独立化 P2）：流式聊天契约整表下沉 `shared/types/chat-stream.ts`
// —— `packages/channels` 的流式消费需要同一份 SSE 载荷契约，而 packages 不得依赖 app。
// 本文件保留既有出口（`@modules/runtime/api/CoreAPI` 的消费者零改动）。
import type { QuestionData, ToolCallSpec } from '@shared/types/chat-stream';

export type {
  ChatStreamChunk,
  DeliverableBlockData,
  DiffBlockData,
  ExecutionPhaseData,
  QuestionData,
  QuestionOption,
  StreamUsageInfo,
  ToolCallSpec,
} from '@shared/types/chat-stream';

/** 流式聊天数据块（2026-12-01 下沉 `shared/types/chat-stream.ts`，此处保留原出口） */

/** 执行阶段数据（2026-12-01 下沉 `shared/types/chat-stream.ts`，此处保留原出口） */

/** 交付物块数据（2026-12-01 下沉 `shared/types/chat-stream.ts`，此处保留原出口） */

/** diff 块数据（2026-12-01 下沉 `shared/types/chat-stream.ts`，此处保留原出口） */

/**
 * 工具调用描述
 *
 * 2026-12-01（packages 独立化 P2）：实现已下沉 `shared/types/chat-stream.ts`
 * （channels 的流式消费需要同一份契约）。本文件保留原出口。
 *
 * `status` **引用** `ToolCallStatus`（唯一事实源：`shared/types/tool-call-status.ts`）——
 * 含 `unknown`（恢复期"副作用不可知"结算态，P0-4）：流式路径**无该值生产者**（生产者 = 恢复期回填），
 * 故此处放宽**不改变任何运行时行为**，仅让"结果不可知"这一真实语义在门面上**有类型可表达**。
 */

/**
 * 工具执行结果（**HTTP 门面 DTO**：全字段必填，含 `executionTime`）。
 *
 * ⚠️ **同名不同物**（全仓 4 处 `ToolResult`）：本处 = HTTP 门面 DTO；另见 `core/types.ts`（协议层载荷）·
 * `utils/toolContract/ToolResult.ts`（工具 `execute()` 契约）· `session/types/tool.ts`（会话侧投影）。
 * 依 `data-contract-unification` §9.2「**同名 ≠ 同物 ⇒ 一律不得看着像就合并**」⇒ **禁止互相合并/赋值**。
 */
export interface ToolResult {
  /**
   * 是否成功（`POST /v1/tools/:name/execute` 出口的判据字段）。
   *
   * 2026-12-02（治理复核）：该字段此前只在 `mapToolExecutionResult` 的运行时对象里出现，
   * 权限 ask / deny / 缺参等**未执行**分支缺省 ⇒ 消费方只能凭 `error` 猜测成功与否。
   * 现统一声明：未执行一律 `false`。
   */
  success?: boolean;
  /** 结构化工具有效载荷（与 `result` 的原始输出区分；失败/未执行 ⇒ `null`） */
  data?: unknown;
  /**
   * F28（2026-11-22）：机器可读拦截 / 失败码（如 `permission_ask` / `permission_denied`）。
   * 与 `error` 文案并存：文案给人看，码用于审计与排障检索。
   */
  metadata?: Record<string, unknown>;
  toolCallId: string;
  toolName: string;
  result: unknown;
  error: string | null;
  /**
   * 2026-12-02（治理复核）：失败分类（`ToolFailureKind` 取值，见 infra toolContract）。
   * 仅失败/非成功形态有值；未声明 ⇒ `null`。HTTP 出口此前漏传该字段。
   */
  failureKind?: string | null;
  executionTime: number;
}

/** 工具元信息 */
export interface ToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  enabled: boolean;
}

/** 会话信息 */
export interface SessionInfo {
  id: string;
  title?: string;
  createdAt: Date;
  updatedAt: Date;
  messageCount: number;
  roundCount: number;
  /** 渠道来源标识，如 'web'、'qq'、'discord' 等 */
  source?: string;
  /**
   * #23（2026-10-30）：会话**持久化状态**（10 态词表，见 `DataSessionStatus`）。
   *
   * 取值直接来自持久层 `UnifiedSession.status`，而非进程内存 `ChatSession.state`
   * —— 后者对 `error` 曾无映射（见 `mapSessionStatusToState`），会把出错会话
   * 显示成正常会话。前端据该字段渲染状态徽标。
   */
  status?: string;
  metadata?: Record<string, unknown>;
  /**
   * P0-1（2026-11-05）：会话工作区状态（**读时派生**，不落库）。
   *
   * 真机背景：worktree 被清理后，会话仍钉在旧根（`metadata.workspacePath` 指向死目录），
   * 此前只有**首次工具调用**才报「路径越界 / ENOENT」。此处提前给出状态，前端可在发消息前
   * 提示「工作区已失效」并引导用户重新定位，而不是等工具连续失败。
   *
   * `unbound` = 未绑定工作区（不是错误）；`invalid` = 全部根已失效；`partial` = 多根场景部分失效。
   * 仅在**详情接口**返回：列表接口逐会话 stat 会拖慢 30s 轮询。
   */
  workspaceStatus?: WorkspaceStatus;
}

/** 会话创建参数 */
export interface SessionCreateParams {
  /** 可选显式会话 id（Phase 1 / Task 1-1：new_once 目标预留确定性 id） */
  id?: string;
  title?: string;
  tags?: string[];
  mode?: string;
  /** 会话元数据（如 workspaceId、workMode 等） */
  metadata?: Record<string, unknown>;
}

/**
 * 2026-12-05（会话工作目录显示与修改）：生效工作目录的来源。
 * - `session` = 会话自定义（`metadata.workspacePath`）
 * - `project` = 项目目录（`projectId → sandboxPath`）
 * - `bare-default` = 平台兜底（编译版会话目录 / 开发版项目根 / 租户工作区）
 */
export type SessionWorkspaceSource = 'session' | 'project' | 'bare-default';

/**
 * 2026-12-05：会话工作目录**生效快照**（`GET /v1/sessions/:id/workspace` 的响应体）。
 *
 * 与工具执行 cwd / 系统提示使用的目录**同源**（`chat/services/sessionWorkspaceInfo`）。
 */
export interface SessionWorkspaceInfo {
  /** 工具下一次执行实际使用的 cwd */
  effectiveCwd: string;
  source: SessionWorkspaceSource;
  /** 会话级覆盖（`metadata.workspacePath`，仅绝对路径）；null = 无覆盖 */
  configuredWorkspace: string | null;
  projectId: string | null;
  /** 主根 + 用户已批准的追加根 */
  roots: string[];
  /** 生效目录是否可用（存在且为目录） */
  status: 'ok' | 'missing';
  /** 严格边界会话（AlwaysOn 隔离轮）⇒ 只读 */
  strict: boolean;
  /** 该会话当前是否正在流式输出（流式中禁止修改目录） */
  isStreaming: boolean;
}

/** 2026-12-05：修改会话工作目录的结果（供 HTTP 映射 404 / 409） */
export type UpdateSessionWorkspaceResult =
  | { ok: true; workspace: SessionWorkspaceInfo }
  | {
      ok: false;
      /**
       * `turn_in_progress` = 会话正在输出（流式中禁止修改）；
       * `invalid_path` = 目标不存在/不是目录；
       * `event_write_failed` = 审计事件写入失败，未修改 metadata（fail-closed）
       */
      reason:
        | 'not_found'
        | 'turn_in_progress'
        | 'strict'
        | 'invalid_path'
        | 'event_write_failed';
    };

/** Agent 任务参数 */
export interface AgentTaskParams {
  description: string;
  prompt: string;
  subagentType?: string;
  model?: string;
  runInBackground?: boolean;
  priority?: 'high' | 'medium' | 'low';
  metadata?: Record<string, unknown>;
  /**
   * #2565：恢复 LOST 任务时复用原 taskId 重新入队（不指定则由 Coordinator 自生成）。
   * 仅供内部恢复路径使用，避免产生"新 taskId + 旧行永久 PENDING"的幽灵行。
   */
  taskId?: string;
}

/** Agent 执行进度 */
export interface AgentProgress {
  agentId: string;
  state: string;
  progress: number;
  message: string;
}

/** Agent 执行结果 */
export interface AgentResult {
  agentId: string;
  content: string;
  state: string;
  summary: {
    durationMs: number;
    tokensUsed: number;
  };
}

/** 文件转换参数 */
export interface ConvertFileParams {
  filePath: string;
  outputFormat?: string;
  options?: Record<string, unknown>;
}

/**
 * CoreAPI 核心接口
 * 应用唯一对外门面，所有模块之间也通过此接口交互
 */
