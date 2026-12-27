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
 * CoreAPI 核心接口
 * 统一的应用门面，为所有外部入口（CLI、Bridge、通道插件）提供一致的功能入口
 liriliri*/

import type {
  ConversionResult,
  FileInfo,
  ToolVisibilityReport,
} from '@modules/tools';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import type { DocWorkflowProgressData } from '@openliri/office/doc/types/outline';
import type { LiriEvent } from '@modules/session/types/events';
import type { RequestPriority } from '@modules/types/requestPriority';
// 状态机方案 阶段 2.1（2026-10-12）：工具调用状态**唯一事实源** = `execution/types.ts`（G14 收敛）。
// 本门面（chunk / SSE / 前端契约）**引用同一类型**，不再自定义 `'running'|'completed'|'failed'` 联合。
import type { ToolCallStatus } from '@openliri/service/execution';
// P1（2026-11-04）：会话级权限模式（UI 第三层写入）的取值域
import type { PermissionMode } from '@openliri/infra/permission';
// P0-1（2026-11-05）：会话工作区状态（详情接口读时派生）
import type { WorkspaceStatus } from '@openliri/infra/utils/toolContract/workspaceRoots';
// P2-7 / G4（2026-09-25）：派生一致性校验结果
import type { DerivationDiff, LiveTurnSnapshot } from '@modules/session';
// C1 站点 7（2026-09-30 D-90）：第三方技能适配器**服务层端口**（见同目录 thirdPartySkillPorts.ts）
import type { ThirdPartySkillAdapterPort } from '@openliri/service/runtime/api/thirdPartySkillPorts';
// C1（2026-09-30 D-92）：插件管理**服务层端口**（见同目录 pluginAdminPorts.ts）
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';
// C1（2026-09-30 D-93）：工具运行时**服务层端口**（见同目录 toolsPorts.ts）
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
// C1（2026-09-30 D-95）：知识库运维 P1**服务层端口**（见同目录 knowledgeOpsPorts.ts）
import type { KnowledgeOpsPort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
// C1（2026-09-30 D-98）：任务运维 P1**服务层端口**（见同目录 taskOpsPorts.ts）
import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
// C1（2026-09-30 D-106）：AI 运维 P1**服务层端口**（见同目录 aiOpsPorts.ts）
import type { AiOpsPort } from '@openliri/service/ports/aiOpsPorts';
// C1（2026-09-30 D-111，零散单点收尾）：三个小域**服务层端口**
import type { QueryOpsPort } from '@openliri/service/runtime/api/queryOpsPorts';
import type { BuddyOpsPort } from '@openliri/service/runtime/api/buddyOpsPorts';
import type { CommandsOpsPort } from '@openliri/service/runtime/api/commandsOpsPorts';
import type { WorkspaceOpsPort } from '@openliri/service/runtime/api/workspaceOpsPorts';
import type { ProjectOpsPort } from '@openliri/service/runtime/api/projectOpsPorts';
// B2（2026-10-30）：按轮摘要（供轮次导航补齐未加载轮次）
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries';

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
import type {
  ChatStreamChunk,
  QuestionData,
  ToolCallSpec,
} from '@shared/types/chat-stream';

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
export interface CoreAPI {
  // ========== 聊天 ==========

  /** 发送消息（同步模式） */
  chat(request: ChatRequest): Promise<ChatResponse>;

  /** 发送消息（流式模式） */
  chatStream(
    request: ChatRequest
  ): AsyncGenerator<ChatStreamChunk, ChatResponse, unknown>;

  /** 解析待处理的用户交互（question 回答），sessionId 可选（多会话精确定位） */
  resolveInteraction(
    questionId: string,
    answers: string[],
    sessionId?: string
  ): Promise<boolean>;

  // ========== 工具 ==========

  /** 执行工具 */
  executeTool(sessionId: string, toolCall: ToolCallSpec): Promise<ToolResult>;

  /** 获取所有已注册工具 */
  listTools(): Promise<ToolInfo[]>;

  /** 获取指定工具详情 */
  getTool(name: string): Promise<ToolInfo | undefined>;

  /**
   * 工具**可见性报表**（P1「可解释性」，2026-10-16，方案 `dev_docs/20261016/工具可见性治理方案`）。
   *
   * 与 `listTools()` 的区别：后者是**注册表全量**（"装了什么"），本方法是**每轮裁剪后的
   * 可见性解释**（"模型这轮为什么看不见它"）。口径与 `filterToolsByTask` 逐条一致，
   * 由 `tools/toolVisibilityReport.ts` 单实现派生 ⇒ 本方法**只读、零行为变更**。
   *
   * @param query.taskType 任务类型（缺省 `'default'`）
   * @param query.extraCategories 额外类别**名**（带图消息追加 `image` / `toolProfile` 映射）。
   *   取自 HTTP 查询串 ⇒ 此处为字符串；实现侧用 `isKnownToolCategory` 校验，非法类别丢弃并告警。
   */
  getToolVisibilityReport(query?: {
    taskType?: string;
    extraCategories?: readonly string[];
  }): Promise<ToolVisibilityReport[]>;

  // ========== 领域只读快照（HTTP 等 service 侧消费；2026-09-30 D-85）==========

  /**
   * Git 上下文快照（**只读**）。
   *
   * 2026-09-30（台账 D-85，C1「口径 C」）：此前 HTTP handler 直接动态导入 app 层
   * `context/GitContextService` ⇒ `service → app` 跨层引用（只在 `R00-003` 里可见）。
   * 改为经本门面暴露 ⇒ **handler 只依赖 service 层**；app 侧动态导入收敛到
   * `CoreAPIImpl`（本仓既有的 sanctioned `service → app` 缝，如 `chatManager` / `chat()`）。
   *
   * ⚠️ **DTO 内联自持**：不引用 app 层类型（`R00-001` 连类型导入也计），字段按结构对齐
   * app 层 `GitContextService.GitStatusInfo`。
   */
  getGitContextSnapshot(): Promise<{
    /** 是否为 Git 仓库 */
    isGitRepo: boolean;
    /** 仓库状态详情（非仓库时为 null） */
    status: {
      branch: string;
      mainBranch: string;
      status: string;
      recentCommits: string;
      userName: string | null;
    } | null;
  }>;

  /**
   * PathGuard 指标快照（只读，HTTP 路由用）。
   *
   * 2026-09-30（台账 D-85，C1「口径 C」）：原 `monitoring-handlers.ts` 直接动态导入
   * `@modules/chat/services/PathGuardService`（`service → app`，仅 `R00-003` 可见）⇒ 收敛到本门面。
   * **DTO 不透明**（`Record<string, unknown>`）：service 侧**仅透传序列化**、不读字段 ⇒ 避免镜像字段漂移。
   */
  getPathGuardMetrics(): Promise<Record<string, unknown>>;

  /** 重置 PathGuard 指标（上一条的写侧对应操作） */
  resetPathGuardMetrics(): Promise<void>;

  // ========== 工作空间（HTTP 路由用；2026-09-30 D-85）==========

  /** 列出工作空间条目（字段与 app 层 `WorkspaceStorage.buildEntries()` 对齐并摊平 meta） */
  listWorkspaceEntries(): Promise<
    Array<{
      id: string;
      name: string;
      path: string;
      description: string | undefined;
      createdAt: string;
      updatedAt: string;
    }>
  >;

  /** 按 id 取工作空间物理路径（不存在时 null） */
  getWorkspacePath(workspaceId: string): Promise<string | null>;

  /** 删除工作空间（按物理路径；与 app 层 `deleteWorkspace(path)` 同义） */
  deleteWorkspace(path: string): Promise<void>;

  // ========== 梦境（HTTP 路由用；2026-09-30 D-87）==========
  // ⚠️ 全部为**不透明 DTO**：service 侧仅透传序列化（原 handler 即如此）⇒ 不镜像 app 字段，免漂移。

  /** 梦境周期列表（分页 / 来源 / 状态 / 时间窗 / 排序；返回值调用方**展开**使用 ⇒ `object`） */
  listDreamCycles(params: {
    page: number;
    pageSize: number;
    triggerSource?: string;
    status?: string;
    startTime?: number;
    endTime?: number;
    sortOrder?: 'asc' | 'desc';
  }): Promise<object>;

  /** 梦境周期查询 + 聚合（app 层 `queryCycles` + `aggregateCycles`） */
  queryDreamCycles(filter: {
    from?: number;
    to?: number;
    triggerSource?: string;
    status?: string;
    statusIn?: string[];
    limit?: number;
    offset?: number;
  }): Promise<{ cycles: unknown; stats: unknown }>;

  /** 读取单个梦境周期（不存在时 null） */
  getDreamCycle(cycleId: string): Promise<unknown | null>;

  /** 读取梦境指标（文件缺失/读取失败时 null —— 原 handler 以 `catch {}` 吞掉） */
  readDreamMetrics(): Promise<unknown | null>;

  // ========== 知识库文档（HTTP 路由用；2026-09-30 D-88）==========
  // `buildIndex()` 的返回值调用方**会 `.map`/`.length` 并读字段** ⇒ 不能用 `unknown`/`object`，
  // 故按消费方**实际读取面**给最小投影 DTO（字段一律 `?: T | undefined`，兼容 app 侧"可选"与"必填含 undefined"两种写法）。

  /** 知识库文档索引（app 层 `FileDocsProvider.buildIndex()`；单例透传） */
  buildKnowledgeDocsIndex(): Promise<
    Array<{
      /** app 侧为**必填** `string`（原调用方直接传入 `path.join` 无回退 ⇒ 据此定必填） */
      relativePath: string;
      content?: string | undefined;
      title?: string | undefined;
      source?: string | undefined;
      category?: string | undefined;
      tags?: string[] | undefined;
    }>
  >;

  /** 清空知识库文档索引缓存（app 层同一单例的 `clearCache()`） */
  clearKnowledgeDocsCache(): Promise<void>;

  // ========== 第三方技能适配器（HTTP 路由用；2026-09-30 D-90）==========

  /**
   * 取得 ClawHub 第三方技能适配器（**服务层端口**，见 `./thirdPartySkillPorts`）。
   *
   * **为什么是"端口 + 单入口"而非平铺方法**：该适配器有 **12+ 方法 / 19 处调用点**，
   * 平铺会撑爆本接口（详见 spec `layer-inversion-a-class-inventory.md` §3.8）。
   * 编排（registry 查找 → `instanceof` 收窄 → `initialize()` → 单例 fallback）内聚在 `CoreAPIImpl`。
   */
  getClawHubSkillAdapter(): Promise<ThirdPartySkillAdapterPort>;

  // ---- 技能 ID 安全 / 权限解析（同批：消除 handler 内剩余 `@modules/skills/**` 动态导入，D-91）----

  /** 技能 ID 校验（app 层 `safeSkillId.validateSkillId`；返回**错误信息**，`null` = 通过） */
  validateSkillId(id: string): Promise<string | null>;

  /** 技能 ID 清洗（app 层 `safeSkillId.sanitizeSkillId`；返回安全目录名，可能为空串） */
  sanitizeSkillId(name: string): Promise<string>;

  /**
   * SKILL.md 是否**声明了敏感权限**（需用户审批）。
   * 合并门面：内部等价于 app 层 `hasSensitivePermission(parseSkillPermissions(text))` ——
   * 合并为**单布尔输出**可避免把 app 的权限类型泄漏到服务层（端口禁止引用 app 类型）。
   */
  skillMdRequiresApproval(skillMdText: string): Promise<boolean>;

  /**
   * 解析 SKILL.md frontmatter（app 层 `skillParser.parseSkillFrontmatter` 的**最小投影**）。
   * 调用方只读 `frontmatter.description`（其余键自行 `as Record<string, unknown>` 收窄），
   * 故此处仅声明 `frontmatter` 存在性与 `description`；`frontmatter` 可为 `undefined`
   * （调用方原用 `?.` 访问 ⇒ 据此定可选）。
   */
  parseSkillFrontmatter(content: string): Promise<{
    frontmatter?: { description?: string | undefined } | undefined;
  }>;

  // ========== 插件管理（HTTP 路由用；2026-09-30 D-92）==========

  /**
   * 取得插件管理端口（**服务层端口**，见 `./pluginAdminPorts`）。
   * 同 `getClawHubSkillAdapter()`：13 方法 / 13 处调用点 ⇒ 走**端口 + 单入口**而非平铺，
   * 避免 `CoreAPI` 膨胀；app 对象引用与 `new NpmDistributor()` 内聚在 `CoreAPIImpl`。
   */
  getPluginAdminPort(): Promise<PluginAdminPort>;

  // ========== 工具运行时（HTTP 路由用；2026-09-30 D-93）==========

  /**
   * 取得工具运行时端口（**服务层端口**，见 `./toolsPorts`）。
   * 8 方法 / 4 文件（`video`/`image`/`knowledge`/`video-task` handler）⇒ 走**端口 + 单入口**。
   */
  getToolsPort(): Promise<ToolsPort>;

  // ========== 知识库运维（HTTP 路由用；2026-09-30 D-95，`knowledge` 域 P1）==========

  /**
   * 取得知识库运维端口（**服务层端口**，见 `./knowledgeOpsPorts`）。
   * P1 = 4 文件 / 13 处 / 4 对（`datasource` · `graph` · 编译调度 · `faq`）；
   * P2/P3（`semantic-index-handlers` · `knowledge-handlers` 43 处）见 spec §3.11。
   */
  getKnowledgeOpsPort(): Promise<KnowledgeOpsPort>;

  // ========== 任务运维（HTTP 路由用；2026-09-30 D-98，`tasks` 域 P1）==========

  /**
   * 取得任务运维端口（**服务层端口**，见 `./taskOpsPorts`）。
   * P1 = 4 文件 / 12 处（`agent1` · `agent2` · `kanban` · `task-handlers`）；
   * P2 = `cron-handlers` 11 处（cron 四件套）；
   * P3 = `plan-flow-handlers` 8 处（任务编排 / 计划 + 任务流注册表）+ `pdca-handlers` 11 处（PDCA）；
   * P4 = `inbox-handlers` + `research-handlers` + `sessionWaitFields` + `goal-routes` 8 处
   * ⇒ **`infrastructure → tasks` 整域清零**（spec §3.12）。
   */
  getTaskOpsPort(): Promise<TaskOpsPort>;

  // ========== AI 运维（HTTP 路由用；2026-09-30 D-106，`ai` 域 P1）==========

  /**
   * 取得 AI 运维端口（**服务层端口**，见 `./aiOpsPorts`）。
   * P1 = 4 文件 / 4 处（`LocalHTTPServiceHelpers` · `knowledge-handlers` · `semantic-index-handlers`
   * · `research-handlers`）；
   * P3（`agent-role` + `auth-access` + `translation`，**静态引用**）·
   * P4 = `llama-handlers` 16 处（本地模型管理五件套）⇒ **`infrastructure → ai` 整域清零**（spec §3.13）。
   */
  getAiOpsPort(): Promise<AiOpsPort>;

  // ========== 查询日志 / Buddy / 命令（零散单点收尾；2026-09-30 D-111）==========

  /** 取得查询日志运维端口（**服务层端口**，见 `./queryOpsPorts`）—— 本批仅覆盖 `analytics-handlers` 所需面 */
  getQueryOpsPort(): Promise<QueryOpsPort>;

  /** 取得 Buddy 运维端口（**服务层端口**，见 `./buddyOpsPorts`）—— 本批 = `buddy-handlers` 所需面 */
  getBuddyOpsPort(): Promise<BuddyOpsPort>;

  /** 取得命令运维端口（**服务层端口**，见 `./commandsOpsPorts`）—— 本批 = `commands-handlers` 所需面 */
  getCommandsOpsPort(): Promise<CommandsOpsPort>;

  /** 取得工作空间运维端口（**服务层端口**，见 `./workspaceOpsPorts`）—— 本批仅覆盖**动态**取用面 */
  getWorkspaceOpsPort(): Promise<WorkspaceOpsPort>;

  /** 取得项目运维端口（**服务层端口**，见 `./projectOpsPorts`）—— 本批仅覆盖**动态**取用面 */
  getProjectOpsPort(): Promise<ProjectOpsPort>;

  // ========== 会话 ==========

  /** 创建新会话 */
  createSession(params?: SessionCreateParams): Promise<SessionInfo>;

  /**
   * 跨会话 Agent 消息投递（Phase 1 / Task 1-1）：运行中会话写入持久 queued 输入；
   * 空闲会话恢复后启动轮次。实现见 `CoreAPIImpl.deliverSessionMessage`。
   */
  deliverSessionMessage?(
    sessionId: string,
    input: {
      content: string;
      source: string;
      sourceSessionId?: string;
      inputId: string;
      idempotencyKey?: string;
    }
  ): Promise<{
    ok: boolean;
    delivery: 'queued' | 'started';
    inputId?: string;
    reason?: string;
  }>;

  /**
   * Task 3-3：向已存在会话追加 `context/steering` 变更通知（source='schedule'）；
   * 仅持久化提示，不 resume、不开启新轮次。
   */
  appendScheduleNotice?(
    sessionId: string,
    input: { message: string; inputId: string }
  ): Promise<{ ok: boolean; reason?: string }>;

  /**
   * D3（2026-08-24）：事件级 fork——从源会话任意历史 seq（boundary）fork 出子会话
   * 复制 [1..boundary] 前缀事件 + 血缘（parentSessionId/seedLength），保留原 seq。
   * boundary 落在 open turn 内或无效时 success=false 并返回 error。
   *
   * 2026-10-16：`truncateBeforeMessageId` —— 只保留该消息**之前**的历史（「编辑并另存为
   * 分支」用），边界由网关在源会话事件上解析并**优先于** `boundary`；解析出的 0 表示
   * 该消息之前无历史（首轮编辑）⇒ 零种子分支（等价空会话）。
   */
  forkSession(
    sourceId: string,
    options?: {
      boundary?: number;
      childTitle?: string;
      childId?: string;
      truncateBeforeMessageId?: string;
      sideChat?: boolean;
    }
  ): Promise<{
    success: boolean;
    session?: SessionInfo;
    boundary?: number;
    copied?: number;
    error?: string;
  }>;

  /** 获取会话信息；存在性检查可跳过持久层消息派生计数 */
  getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<SessionInfo | undefined>;

  /**
   * 2026-12-05：会话工作目录**生效快照**（只读）。
   *
   * 与工具执行 cwd / 系统提示同源解析；会话不存在（含跨身份）⇒ `undefined`（handler 映射 404）。
   */
  getSessionWorkspaceInfo(
    sessionId: string
  ): Promise<SessionWorkspaceInfo | undefined>;

  /**
   * 2026-12-05：修改**当前会话**工作目录（仅写 `metadata.workspacePath`）。
   *
   * - `workspacePath: null` ⇒ 清除会话覆盖，回落到项目目录 / 兜底目录；
   * - 会话不存在 ⇒ `not_found`；流式中 ⇒ `busy`；严格边界会话 ⇒ `strict`（均 409）；
   * - 成功时追加 `session/workspace_changed` 事件并返回变更后的生效快照。
   */
  updateSessionWorkspace(
    sessionId: string,
    workspacePath: string | null,
    options?: {
      allowDuringTurn?: boolean;
      expectedMetadataRevision?: number;
      suppressMetaBroadcast?: boolean;
    }
  ): Promise<UpdateSessionWorkspaceResult>;

  /**
   * P2-7 / G4（2026-09-25）：**派生一致性校验**（比对纯事件派生基线 vs 落盘投影）。
   *
   * **只报告事实、不改写**（自动修复会掩盖根因）。`available=false` 表示该会话
   * 无事件日志或无 v1（`messageId`）事件 ⇒ **无法校验**（**不是**"一致"）。
   */
  verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }>;

  /** 获取会话消息列表
   * @param query.limit 分页大小（传 >0 时启用分页，取末尾 limit 条；不传返回全量，行为不变）
   * @param query.before lastEventSeq 游标（可选，返回该游标之前的消息）
   */
  getSessionMessages(
    sessionId: string,
    query?: {
      limit?: number;
      before?: number;
      maxVisible?: number;
      /** 稳定历史分页游标（不透明 token；绑定 sessionId/scope） */
      cursor?: string;
      /** P0-4：`true` = 审计视图（含 PDCA 步骤消息）；缺省只返回用户面消息 */
      includeTaskMessages?: boolean;
    }
  ): Promise<{
    messages: Array<{
      id: string;
      role: string;
      content: string;
      timestamp: number;
      tool_calls?: Array<Record<string, unknown>>;
      blocks?: Array<Record<string, unknown>>;
      firstEventSeq?: number;
      lastEventSeq?: number;
    }>;
    hasMore: boolean;
    nextCursor?: string;
    backwardsCursor?: string;
    projectionRevision?: string;
  }>;

  /**
   * B2（2026-10-30）：整会话**按轮摘要**（`roundIndex` 为绝对轮号）。
   *
   * 供轮次导航/消息摘要**一次请求**补齐未加载轮次（尾部分页下只有最近一页有文本）。
   * @param query.limit 只返回最近 N 轮（缺省 100，上限 500）
   */
  getSessionRoundSummaries(
    sessionId: string,
    query?: { limit?: number }
  ): Promise<SessionRoundSummariesResult>;

  /**
   * M1 事件溯源：获取会话事件流
   *
   * 首次访问时若 events.jsonl 不存在但 messages.jsonl 存在，自动触发迁移。
   * 返回结果含 tailSeq 与 hasMore，支持增量拉取。
   */
  getSessionObservation(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservation;
    liveTurnSnapshot: LiveTurnSnapshot | null;
  } | null>;
  getSessionEvents(
    sessionId: string,
    query?: {
      fromSeq?: number;
      toSeq?: number;
      beforeSeq?: number;
      types?: Array<string>;
      limit?: number;
      /**
       * 尾优先窗口（N-45，2026-09-20）：未传 `fromSeq` 时取**最后 limit 条**，
       * 供"只关心末轮标记"的读时派生使用（如 `turn/end` 的 finishReason）。
       */
      recent?: boolean;
    }
  ): Promise<{
    events: Array<LiriEvent>;
    tailSeq: number;
    hasEarlier: boolean;
    hasMore: boolean;
    liveTurnSnapshot?: LiveTurnSnapshot | null;
  }>;

  /** 立即复位「启动期崩溃恢复判 failed_stale」的会话（清标记 + ERROR→ACTIVE） */
  recoverStaleSession(sessionId: string): Promise<boolean>;

  /**
   * 更新消息的 blocks 结构。
   *
   * - `text`：同步正文（避免导出/下一轮仍读到旧文案）
   * - `override`：历史消息需同时写入会话元数据的读时覆盖表（只存正文 / 隐藏块 id，
   *   不存整份 blocks —— 派生读为主源时仅写投影对前端不可见）
   */
  updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: { content?: string; hiddenBlockIds?: string[] }
  ): Promise<void>;

  /** 删除单条消息（软删除） */
  deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{
    success: boolean;
    messages: Array<Record<string, unknown>>;
  }>;

  /** 截断消息（回退到指定消息之前） */
  truncateMessages(
    sessionId: string,
    beforeMessageId: string
  ): Promise<{
    success: boolean;
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    deletedMessageIds: string[];
    undoResults: Array<{ roundId: number; success: boolean; error?: string }>;
  }>;

  /** 列出所有会话 */
  listSessions(): Promise<SessionInfo[]>;

  /** 删除会话 */
  deleteSession(sessionId: string): Promise<void>;

  /** 2026-12-26（Phase 35）：列出会话回收站条目 */
  listSessionTrash(): Promise<
    Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
      title?: string;
      messageCount?: number;
    }>
  >;

  /** 2026-12-26（Phase 35）：从回收站恢复最近删除的会话 */
  restoreSessionFromTrash(
    sessionId: string,
    trashId?: string
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reason?: 'not_found' | 'already_exists' | 'invalid';
  }>;

  /** 清除会话（可选按 moduleType 过滤；仅清理当前身份可访问的会话） */
  clearAllSessions(moduleType?: string): Promise<void>;

  /** 切换当前会话 */
  switchSession(sessionId: string): Promise<void>;

  /**
   * 重命名会话标题
   * @param source E-3（2026-08-23）：'user'（手动改名，titleStage=manual）| 'ai'（AI 精化，titleStage=final），默认 'user'
   */
  renameSession(
    sessionId: string,
    title: string,
    source?: 'user' | 'ai'
  ): Promise<void>;

  /** 更新会话元数据（模型绑定、工作空间、任务分工、置顶等） */
  updateSessionMeta(
    sessionId: string,
    meta: {
      model?: string;
      /** plan/do 工作模式（见 `.trae/specs/plan-do-mode.md`；输入区开关写入，缺省由前端按 plan 派生） */
      workMode?: 'plan' | 'do';
      /**
       * B1（2026-11-09）：会话自主度（`demand` = 许愿式）。缺省 ⇒ 不改动；
       * 取值校验见 `chat/autonomy.ts`（HTTP 边界非法值 400）。
       */
      autonomy?: 'interactive' | 'demand';
      workspaceId?: string;
      providerId?: string;
      tasksOverride?: Record<string, string>;
      pinned?: boolean;
      /** P4b（2026-10-16）：会话级工具 profile 能力标签（`media` / `coding` 等）⇒ 追加对应工具类别 */
      toolProfile?: string[];
      /**
       * PR-3（2026-10-23）：会话级审批模式。`auto-local` = 只读 + 工作区内本地写自动执行
       * （受 `FEATURE_SESSION_AUTO_LOCAL` 开关约束；缺省 `ask`）。
       */
      approvalMode?: 'ask' | 'auto-local';
      /**
       * P1（2026-11-04）：会话级**权限模式**（UI 第三层写入；9 档，取值域
       * `PERMISSION_MODES`）。缺省 ⇒ 不改动；`null` ⇒ 清除会话覆盖、跟随进程默认档。
       */
      permissionMode?: PermissionMode | null;
      /**
       * 2026-12-19（P0 默认安全）：会话级沙箱权限位（三档 preset 写入；缺省 ⇒ 跟随全局
       * `sandbox.permissionLevel`）。
       */
      sandboxPermissionLevel?: 'readonly' | 'standard' | 'full';
      /**
       * §九（2026-11-03）：会话工作区（绝对路径）。
       *
       * 仅用于"项目重新定位"时把 `metadata.workspacePath === 旧路径` 的会话**同步跟随**到新路径；
       * 常规客户端切换工作区仍走请求体 `workspace_path`（见 `resolveRequestWorkspaceUpdate`）。
       * 2026-12-05：`null` = 清除会话覆盖（回落到项目目录 / 裸会话兜底）。
       */
      workspacePath?: string | null;
      /** 2026-12-25：会话级已读游标（事件 seq，单调前进） */
      lastReadSeq?: number;
      lastReadAt?: number;
      /** 2026-12-25：会话归档时间（ISO 字符串；null 清除归档） */
      archivedAt?: string | null;
      /** 2026-12-25：会话分区；null 清除 */
      section?: string | null;
      /** 2026-12-25：乐观并发期望 metadataRevision；不匹配抛 SessionMetadataConflictError */
      expectedMetadataRevision?: number;
      /** 2026-12-25：会话级附件成员；null 清除 */
      attachments?:
        | import('@modules/session/kernel/SessionAttachments').SessionAttachment[]
        | null;
      /** 2026-12-25：崩溃恢复策略（resume|ask|off） */
      autoResumeMode?: 'resume' | 'ask' | 'off';
      /** 2026-12-25：崩溃恢复尝试计数/时间/settled（人工恢复决策 API 使用） */
      autoResumeAttempts?: number;
      autoResumeLastAttemptAt?: number;
      autoResumeSettled?: boolean;
    }
  ): Promise<void>;

  /** 生成会话标题 */
  generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null>;

  /** 获取当前会话 */
  getCurrentSession(): Promise<SessionInfo | undefined>;

  // ========== Agent ==========

  /** 执行 Agent 任务 */
  executeAgentTask(params: AgentTaskParams): Promise<AgentResult>;

  /** 获取 Agent 进度 */
  getAgentProgress(agentId: string): Promise<AgentProgress | undefined>;

  // ========== 文件转换 ==========

  /** 转换文件为 Markdown */
  convertFile(params: ConvertFileParams): Promise<ConversionResult>;

  /** 检测文件类型 */
  detectFileType(filePath: string): Promise<FileInfo>;
}
