/** 工作模式：plan（计划）/ do（执行） */
export type WorkMode = "plan" | "do";

/**
 * B1（2026-11-09）：会话自主度。
 * - `interactive`（缺省）：既有逐轮交互；
 * - `demand`：许愿式 —— 用户只给目标，自动规划/执行/验收/交付。
 * 事实来源为后端 `metadata.autonomy`（缺省/脏值 ⇒ 视为 `interactive`）。
 */
export type AutonomyMode = "interactive" | "demand";

/**
 * PR-3（2026-10-23）：会话级审批模式。
 * - `ask`（默认）：所有需要审批的工具都人工确认；
 * - `auto-local`：只读 + **会话工作区内**的本地写自动执行（shell / 外部 / 越界写仍需审批）。
 */
export type ApprovalMode = "ask" | "auto-local";

/**
 * P1（2026-11-04）：会话级**权限模式**（第三层；覆盖进程默认档 `PERMISSION_MODE`）。
 *
 * 取值域与后端 `@openliri/infra/common` 的 `PERMISSION_MODES` **同集合**（2026-11-11 起 5 档）：
 * 后端对非法值 400（`permission_mode must be one of …`）⇒ 漂移会显式报错，不静默降级。
 * `null` = 清除会话覆盖、跟随进程默认档。
 *
 * 收缩前的 `acceptEdits` / `ask` / `alwaysAsk` / `strict` 已并入 `default` / `plan`，
 * 后端读取旧数据时会归一，前端不再出现这四个值。
 */
export type SessionPermissionMode =
  "default" | "plan" | "dontAsk" | "auto" | "bypass";

/**
 * 默认安全三档 preset（2026-12-19）：与后端 `@openliri/infra/permission`
 * 的 `SECURITY_TIERS` 同集合；通过 `PATCH /v1/sessions/:id/meta { security_tier }`
 * 由后端单一映射到 approval_mode / permission_mode。
 */
export type SecurityTier = "workspace" | "ask" | "full";

/** 会话级沙箱权限位（源：metadata.sandboxPermissionLevel；缺省跟随全局配置） */
export type SessionSandboxPermissionLevel = "readonly" | "standard" | "full";

/**
 * 2026-12-20（P0 默认安全 Web UI）：后端 `PATCH /v1/sessions/:id/meta { security_tier }`
 * 回显的 `security_preset`（由后端 `resolveSecurityTier` 单一映射给出，前端不自行换算）。
 */
export interface SecurityTierPreset {
  tier: SecurityTier;
  approvalMode: ApprovalMode;
  permissionMode: SessionPermissionMode;
  sandboxEnabled: boolean;
  permissionLevel: SessionSandboxPermissionLevel;
}

/**
 * 回复详略档（`/effort` 与输入区「回复设置」共用；源：会话 metadata.effortLevel）
 * `auto` = 不注入任何指令（与未设置等价）。
 */
export type ReplyEffortLevel = "low" | "medium" | "high" | "auto";

/**
 * #23（2026-10-30）：会话**持久化状态**（与后端 `DataSessionStatus` 10 态词表一致）。
 *
 * 来源：后端 `GET /v1/sessions`（`SessionInfo.status`，取自持久层 `UnifiedSession.status`）。
 * 此前该字段未上接口 ⇒ 前端无从区分「正常 / 已暂停 / 出错」会话。
 */
export type SessionStatus =
  | "active"
  | "paused"
  | "ended"
  | "archived"
  | "idle"
  | "running"
  | "requires_action"
  | "completed"
  | "error"
  | "aborted";

/**
 * P0-1（2026-11-05）：会话工作区状态（后端 `GET /v1/sessions/:id` 的 `workspaceStatus`）。
 *
 * - `unbound`：会话未绑定工作区（不是错误）；
 * - `ok`：全部根可用；
 * - `partial`：多根场景下部分根已失效；
 * - `invalid`：全部根已失效（典型：worktree 被清理后会话仍钉在旧根）。
 *
 * 取值与后端 `WorkspaceStatusState`（infra `toolContract/workspaceRoots`）同集合。
 */
export type WorkspaceStatusState = "unbound" | "ok" | "partial" | "invalid";

export interface WorkspaceStatus {
  state: WorkspaceStatusState;
  /** 会话当前的工作区根（首根 = 主工作区） */
  roots: string[];
  /** 已失效的根 */
  missingRoots: string[];
}

/**
 * 2026-12-05（会话工作目录显示与修改）：生效工作目录快照
 * （后端 `GET /v1/sessions/:id/workspace`）。
 *
 * 与工具实际 cwd / 系统提示使用的目录**同源**。
 */
export type SessionWorkspaceSource = "session" | "project" | "bare-default";

export interface SessionWorkspaceInfo {
  effectiveCwd: string;
  source: SessionWorkspaceSource;
  /** 会话级覆盖（仅绝对路径）；null = 无会话覆盖 */
  configuredWorkspace: string | null;
  projectId: string | null;
  /** 主根 + 已批准的追加根 */
  roots: string[];
  status: "ok" | "missing";
  /** 严格边界会话（任务隔离区管理）⇒ 只读 */
  strict: boolean;
  /** 当前是否流式输出（流式中禁止修改） */
  isStreaming: boolean;
}

/** 计划产物审阅状态（源：metadata.planArtifact.status） */
export type PlanArtifactStatus =
  | "pending_review"
  | "revision_requested"
  | "rejected"
  | "approved";

/** 计划历史修订快照 */
export interface PlanArtifactRevision {
  markdown: string;
  title?: string;
  revision: number;
  status: PlanArtifactStatus;
  submittedAt: number;
  approvedAt?: number;
  feedback?: string;
  feedbackAt?: number;
  rejectionReason?: string;
  rejectedAt?: number;
}

/** Plan 模式提交的计划产物（源：metadata.planArtifact 展平） */
export interface PlanArtifact {
  id: string;
  markdown: string;
  title?: string;
  revision: number;
  status: PlanArtifactStatus;
  submittedAt: number;
  approvedAt?: number;
  feedback?: string;
  feedbackAt?: number;
  rejectionReason?: string;
  rejectedAt?: number;
  history?: PlanArtifactRevision[];
}

export interface Session {
  id: string;
  /** 会话持久化状态（缺省 = 后端未提供，按正常会话处理） */
  status?: SessionStatus;
  /**
   * A6（2026-12-02）：崩溃恢复标记（源：后端 `metadata.crashRecovery`）。
   *
   * 已知取值：`failed_stale`（空闲超阈值 ⇒ 标 ERROR）、`recovered_paused`（转为可恢复暂停）、
   * `resumed`（已续跑）。用于给「已暂停 / 出错」徽标补充**真实原因摘要**（CS02：只认结构化标记）。
   */
  crashRecovery?: string;
  /**
   * A6（2026-12-02）：启动期状态对账标记（源：后端 `metadata.statusReconcile`）。
   *
   * 已知取值：`empty_active`（创建后从未有活动的空会话被纠正为暂停）。
   */
  statusReconcile?: string;
  /**
   * 2026-11-21（真机治理 P1-2）：最近一次审批卡**过期且未执行**的时间戳
   * （源：`metadata.approvalExpiredAt` 展平）。
   *
   * 过期后状态已收敛为 `active`（卡不可回复），故不能靠 `status` 区分；
   * 列表据此显示「审批已过期（未执行）」。用户重新发言后后端清除该标记。
   */
  approvalExpiredAt?: number;
  /** 会话的 Plan/Do 工作模式（源：metadata.workMode 展平） */
  workMode?: WorkMode;
  /** 计划产物（源：metadata.planArtifact 展平；Plan 模式 submit 写入） */
  planArtifact?: PlanArtifact;
  /** B1（2026-11-09）：会话自主度（源：metadata.autonomy 展平；缺省 === interactive） */
  autonomy?: AutonomyMode;
  /** PR-3：会话级审批模式（源：metadata.approvalMode 展平；缺省 ask） */
  approvalMode?: ApprovalMode;
  /**
   * P1（2026-11-04）：会话级权限模式（源：`metadata.permission_mode` 展平）。
   * 缺省/`null` ⇒ 跟随进程默认档（UI 显示「跟随默认」）。
   */
  permissionMode?: SessionPermissionMode;
  /**
   * 2026-12-20（P0 默认安全 Web UI）：会话级沙箱权限位（源：metadata.sandboxPermissionLevel 展平）。
   * 三档 preset 写入；缺省/脏值 ⇒ undefined（跟随全局 sandbox.permissionLevel）。
   */
  sandboxPermissionLevel?: SessionSandboxPermissionLevel;
  /** 会话类型（源：metadata.sessionType / 顶层 type 展平；本地桌面会话为 local） */
  sessionType?: string;
  /** 会话的回复详略档（源：metadata.effortLevel 展平；未设置 ⇒ auto） */
  effortLevel?: ReplyEffortLevel;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  roundCount: number;
  agentId?: string;
  agentName?: string;
  source?: string;
  tokenUsage?: {
    totalInput: number;
    totalOutput: number;
  };
  /** 标记该会话标题是否已由 AI 自动生成或用户手动重命名 */
  titleAutoGenerated?: boolean;

  /** M1-T1.3（2026-08-31）：列表置顶标记（源：metadata.pinned 展平） */
  pinned?: boolean;
  /** 2026-12-25：会话分区标签（源：metadata.section 展平） */
  section?: string;
  /** 2026-12-25：元数据乐观并发版本（源：metadata.metadataRevision 展平） */
  metadataRevision?: number;
/** 2026-12-26：sidechat 侧会话标记（源：metadata.sideChat 展平） */
sideChat?: boolean;
  /** 2026-12-27（Phase 38 / Issue #55）：fork/sidechat 来源父会话（源：metadata.parentSessionId 展平） */
  parentSessionId?: string;
  /** 2026-12-26：崩溃恢复自动续跑策略（源：metadata.autoResumeMode 展平） */
  autoResumeMode?: "resume" | "ask" | "off";

  /** ===== 会话绑定资源（用于会话级模型和工作空间管理） ===== */

  /** 该会话绑定的模型 ID（空表示使用全局默认模型） */
  modelId?: string;

  /** 该会话绑定的 Provider ID（与 modelId 配合使用） */
  providerId?: string;

  /** 该会话所属的工作空间 ID（空表示不属于任何工作空间） */
  workspaceId?: string;

  /**
   * N-64（2026-09-20）：该会话所属**项目 ID** —— 项目归属的**权威事实面**
   * （后端 `effectiveProjectId()` 即按 `metadata.projectId` 优先判定，legacy
   * `workspaceId` 的 `project-` 前缀仅作兜底）。
   */
  projectId?: string;

  /** 该会话绑定的工作空间物理路径 */
  workspacePath?: string;

  /**
   * P0-1（2026-11-05）：工作区状态（后端**详情接口**读时派生；列表接口不返回）。
   *
   * 真机背景：worktree 被清理后会话仍钉在旧根，此前只有首次工具调用才报
   * 「路径越界 / ENOENT」。`invalid` = 全部根已失效，`partial` = 多根场景部分失效。
   */
  workspaceStatus?: WorkspaceStatus;

  /** 该会话的任务分工覆盖（仅覆盖部分任务类型，未覆盖的走全局配置） */
  tasksOverride?: Partial<import("./model").TaskModelConfig>;

  /** ===== 运行时元数据 ===== */

  /** 会话元数据（后端 DataSessionMetadata 投影） */
  metadata?: {
    workMode?: WorkMode;
    planArtifact?: PlanArtifact;
    /** B1（2026-11-09）：会话自主度（`demand` = 许愿式；缺省 === interactive） */
    autonomy?: AutonomyMode;
    /** PR-3：会话级审批模式（`auto-local` = 只读 + 工作区内本地写自动执行） */
    approvalMode?: ApprovalMode;
    /** P1（2026-11-04）：会话级权限模式（9 档；`null`/缺省 ⇒ 跟随进程默认档） */
    permission_mode?: SessionPermissionMode | null;
    /** 2026-12-20：会话级沙箱权限位（三档 preset 写入） */
    sandboxPermissionLevel?: SessionSandboxPermissionLevel;
    /** 会话类型（本地桌面会话 = local） */
    sessionType?: string;
    roundCount?: number;
    /** #2821：历史会话用量事实源（消息无逐条 usage 时概览回退读取） */
    tokenUsage?: {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      estimatedCostUsd?: number;
      totalTokens?: number;
      lastPromptTokens?: number;
    };
    rollbackCount?: number;
    isStreaming?: boolean;
    roundIndex?: Record<string, number>;
    roundCounter?: number;
    /** A1 临时对话：temporary 会话不入历史/记忆/FTS（持久化标记，CS02） */
    temporary?: boolean;
  };
}
