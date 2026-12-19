/**
 * 权限上下文接口
 */
import type { SandboxExecutionSignal } from '@openliri/infra/utils/toolContract/Tool';
import type { PermissionMode } from '../PermissionMode';

export interface PermissionContext {
  /**
   * 会话ID（可选）
   */
  sessionId?: string;

  /**
   * 本次工具调用的 id（可选；2026-11-12）。
   *
   * 用途：审批卡 metadata 记下它，用户**拒绝**时据此给该调用写终态结果并续跑
   * （否则模型永远收不到"被拒绝"这一事实，会话停在等待审批）。
   */
  toolCallId?: string;

  /**
   * P0-4 / B16（2026-12-15）：本次调用所属回合号（审批卡 metadata.turn，续跑绑定键）。
   */
  turn?: number;

  /**
   * 用户ID（可选）
   */
  userId?: string;

  /**
   * 工具名称
   */
  toolName: string;

  /**
   * 用户角色（可选）
   */
  userRole?: string;

  /**
   * 用户**全部**角色（可选；P2-6，2026-11-11）。
   *
   * 为什么与 `userRole` 并存：`userRole` 是**主角色**（风险策略等单值消费方沿用），
   * 而细粒度 RBAC 应按**角色并集**判定 —— 否则已认证用户的第二个及之后角色的绑定
   * 永远不生效。缺省 ⇒ 回落到 `userRole` 单值。
   */
  userRoles?: string[];

  /**
   * 客户端IP（可选）
   */
  clientIp?: string;

  /**
   * 工具输入
   */
  input: Record<string, unknown>;

  /**
   * 元数据（可选）
   */
  metadata?: Record<string, unknown>;

  /**
   * PR-3（2026-10-23）：**会话级审批模式**（会话元数据 `approvalMode`，默认 `ask`）。
   *
   * - `ask`：每次按风险默认档走人工审批（改造前行为）；
   * - `auto-local`：**风险默认档**里额外自动放行「本地写 + 路径全在会话工作区内」，
   *   其余（SHELL / EXTERNAL / UNDECLARED / 越界写）仍人工。
   *
   * 仅在 `FEATURE_SESSION_AUTO_LOCAL` 开启时生效（默认关 ⇒ 零行为变更）。
   */
  approvalMode?: 'ask' | 'auto-local';

  /**
   * P1（2026-11-04）：**会话级权限模式**（会话元数据 `permission_mode`）。
   *
   * 优先级：本字段（会话）> `PermissionManager` 的进程默认档（`PERMISSION_MODE` 环境变量）。
   * 缺省 ⇒ 用进程默认档（改造前行为）。由执行入口按 `sessionId` 取出后注入，
   * 而不是调用 `setMode()` 改全局单例 —— 多会话并发时后者会串档。
   */
  permissionMode?: PermissionMode;

  /**
   * PR-3：会话工作区路径（`auto-local` 的写操作边界；缺省 ⇒ 不自动放行写）。
   */
  workspacePath?: string;

  /**
   * P1（2026-11-04，方案 §3.6）：会话的**工作区根列表**（首根 = 主工作区）。
   *
   * 由执行入口按 `sessionId` 统一解析后注入（`resolveRoots`），消费方只有
   * `auto-local` 的边界判定：任一根之内即视为在界内（`findWorkspaceEscapeInRoots`）。
   * 缺省 ⇒ 回落到单根 `workspacePath`（与改造前逐字一致）。
   */
  workspaceRoots?: string[];

  /**
   * 2026-12-19：`auto-local` 的**附加本地可写根**（应用受管目录 `output/`、`temp/`）。
   *
   * 与 `workspaceRoots` 分开：后者受 `FEATURE_WORKSPACE_MULTI_ROOT` 灰度约束，而受管目录
   * 只对**未声明工作区的裸会话**由执行入口注入，必须在该开关默认关闭时也生效 ——
   * 否则裸会话写 temp/output 仍逐条审批（session_mxtbndkb055f60ad73 的 6 张 temp 写卡）。
   */
  autoLocalRoots?: string[];

  /**
   * P2（2026-11-04，方案 §3.3）：所属**长程任务 id**（缺省 ⇒ 审批卡不提供"本任务都允许"）。
   *
   * 判定层会先取本字段，取不到再用 `getActiveTaskId(sessionId)` 兜底解析。
   */
  taskId?: string;

  /**
   * PR-3a（2026-10-23）：本次执行的**沙箱上下文**（由执行入口注入）。
   *
   * 当前只用于审批卡留证（`sandboxMode` / `sandboxPermissionLevel`），
   * **不参与** allow / ask / deny 判定（豁免判定在 PR-3b 统一落地）。
   * 缺省 ⇒ 视为"未沙箱"（fail-closed）。
   */
  sandbox?: SandboxExecutionSignal;

  /**
   * P0（2026-11-17）：会话自主度（`metadata.autonomy`）。
   *
   * 仅 `demand`（许愿式）参与判定：把分类器的 `requiresApproval`（非危险 / 未收录命令）
   * 降级为自动放行（工作区外写仍人工），兑现"中途最多问一次"。
   * 缺省 ⇒ 与改造前一致（逐条按档判定）。
   */
  autonomy?: 'interactive' | 'demand';

  /**
   * P2-6（2026-12-05）：本次执行的**实际工具 cwd**（`ToolUseContext.options.cwd`）。
   *
   * 多根 / worktree 隔离下 `workspaceRoots[0]` 未必是相对路径的真实基准；
   * 判定层优先用它，取不到再回落 `workspacePath` / `workspaceRoots[0]`。
   */
  executionCwd?: string;
}

/**
 * 创建权限上下文
 * @param params 上下文参数
 * @returns 权限上下文对象
 */
export function createPermissionContext(params: {
  toolName: string;
  input: Record<string, unknown>;
  sessionId?: string;
  /** 2026-11-12：本次调用 id（审批卡留证；用户拒绝时据此写终态结果并续跑） */
  toolCallId?: string;
  userId?: string;
  /** 请求级角色（多租户 P0 阶段 2）：缺省 ⇒ `PermissionManager` 回退进程级角色 */
  userRole?: string;
  /** P2-6（2026-11-11）：请求级**全部**角色（RBAC 按并集判定；缺省回落 `userRole`） */
  userRoles?: string[];
  metadata?: Record<string, unknown>;
  /** PR-3：会话级审批模式（缺省 `ask`） */
  approvalMode?: 'ask' | 'auto-local';
  /** P1（2026-11-04）：会话级权限模式（缺省 ⇒ 用进程默认档） */
  permissionMode?: PermissionMode;
  /** PR-3：会话工作区路径（`auto-local` 的写边界） */
  workspacePath?: string;
  /** P1（2026-11-04）：会话工作区根列表（缺省 ⇒ 回落单根 `workspacePath`） */
  workspaceRoots?: string[];
  /** 2026-12-19：`auto-local` 附加本地可写根（受管 output/temp；仅裸会话注入） */
  autoLocalRoots?: string[];
  /** P2（2026-11-04，§3.3）：所属长程任务 id（缺省 ⇒ 不提供任务档审批选项） */
  taskId?: string;
  /** PR-3a：本次执行的沙箱上下文（仅供审批卡留证，不改判定） */
  sandbox?: SandboxExecutionSignal;
  /** P0（2026-11-17）：会话自主度（仅 `demand` 参与判定，见 `PermissionContext.autonomy`） */
  autonomy?: 'interactive' | 'demand';
  /** P2-6（2026-12-05）：本次执行的实际工具 cwd（相对路径判定优先基准） */
  executionCwd?: string;
}): PermissionContext {
  return {
    sessionId: params.sessionId,
    toolCallId: params.toolCallId,
    userId: params.userId,
    toolName: params.toolName,
    userRole: params.userRole,
    userRoles: params.userRoles,
    input: params.input,
    metadata: params.metadata,
    approvalMode: params.approvalMode,
    permissionMode: params.permissionMode,
    workspacePath: params.workspacePath,
    workspaceRoots: params.workspaceRoots,
    autoLocalRoots: params.autoLocalRoots,
    taskId: params.taskId,
    sandbox: params.sandbox,
    autonomy: params.autonomy,
    executionCwd: params.executionCwd,
  };
}

/**
 * 扩展权限上下文
 * @param context 原始上下文
 * @param extensions 扩展内容
 * @returns 扩展后的上下文
 */
export function extendPermissionContext(
  context: PermissionContext,
  extensions: Partial<PermissionContext>
): PermissionContext {
  return {
    ...context,
    ...extensions,
    input: {
      ...context.input,
      ...(extensions.input || {}),
    },
    metadata: {
      ...context.metadata,
      ...(extensions.metadata || {}),
    },
  };
}
