// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P1「单一入口」（`dev_docs/20261027/工具权限体系归一化方案-20261027.md` §5）——
 * `authorizeToolCall`：**一次工具调用授权判定的唯一调用点**。
 *
 * 背景（方案 §2 B2）：`ToolExecutionService.execute`（Agent 主链）走
 * `PermissionManager.checkPermissionForTool`，而 `ToolManager.executeTool`
 * （HTTP `POST /v1/tools/:name/execute`、部分远程/CoreAPI 入口）**没有任何权限门**
 * （`DefaultToolPolicy.evaluate()` 恒 allow）⇒ 绕过全部规则与审批。
 *
 * 本函数只做两件事：
 * 1. 统一入参（`toolName` / `args` / 上下文）；
 * 2. 把 `checkPermissionForTool` 的返回归一为 `AuthorizeOutcome`（P1-3 决策 DTO）。
 *
 * **不复制任何判定逻辑**：ask ⇒ 提交 Inbox 审批卡片的唯一实现仍在
 * `PermissionManager.checkPermissionForTool` 内（避免出现第二套口径）。
 */

import type { PermissionDenyInfo } from './types/PermissionDecision';
import type { PermissionMode } from './PermissionMode';
import type { WorkMode } from '../utils/contracts/workMode';
import {
  checkPlanModeToolAccess,
  type PlanModeToolLike,
} from './planModeGate';

/** 工具授权上下文（与 `PermissionManager.checkPermissionForTool` 的 `context` 同构） */
export interface ToolAuthorizeContext {
  sessionId?: string;
  /** 2026-11-12：本次调用 id（审批卡留证；用户拒绝时据此写终态结果并续跑） */
  toolCallId?: string;
  userId?: string;
  userRole?: string;
  /** P2-6（2026-11-11）：全部角色（RBAC 按并集判定；缺省回落 `userRole`） */
  userRoles?: string[];
  /**
   * 权限上下文元数据（与 `PermissionContext.metadata` 同口径）。
   * `goalText` 供语义护栏；其余键（如 `source`）仅留证，不参与判定。
   */
  metadata?: Record<string, unknown>;
  /** 会话工作模式（`metadata.workMode`）；`plan` 时只读边界在授权前硬拒绝 */
  workMode?: WorkMode;
  /** 会话级审批模式（缺省 ⇒ 权限层按 `ask` 处理） */
  approvalMode?: 'ask' | 'auto-local';
  /** P1（2026-11-04）：会话级权限模式（缺省 ⇒ 权限层的进程默认档） */
  permissionMode?: PermissionMode;
  /** 会话工作区路径（`auto-local` 的写边界） */
  workspacePath?: string;
  /**
   * P1（2026-11-04，方案 §3.6）：会话工作区**根列表**（首根 = 主工作区）。
   * 缺省 ⇒ 权限层回落单根 `workspacePath`（行为不变）。
   */
  workspaceRoots?: string[];
  /** 2026-12-19：`auto-local` 附加本地可写根（受管 output/temp；仅裸会话注入） */
  autoLocalRoots?: string[];
  /** P2-6（2026-12-05）：本次执行的实际工具 cwd（相对路径 / 越界判定优先基准） */
  executionCwd?: string;
  /** P2（2026-11-04，§3.3）：所属长程任务 id（缺省 ⇒ 判定层按会话活跃任务兜底解析） */
  taskId?: string;
  /** 本次执行的沙箱信号（仅审批卡留证，不参与判定） */
  sandbox?: unknown;
  /**
   * P0（2026-11-17）：会话自主度（`metadata.autonomy`）。
   * `demand`（许愿式）⇒ 分类器的非危险 ask 降级为自动放行（工作区外写仍人工）。
   */
  autonomy?: 'interactive' | 'demand';
  /** 非幂等工具重试 ⇒ 本应放行的决策升级为 ask */
  forceAskReason?: string;
  /** 已注册工具对象（风险按声明式派生；缺省 ⇒ 权限层回退旧启发式） */
  tool?: unknown;
  /**
   * PTC（2026-12-25）：子调用模式 —— 命中 `ask` 时**不提交 Inbox 审批卡**
   * （程序内无法挂起等待；由调用方返回 `APPROVAL_REQUIRED` 引导改用原生工具）。
   */
  suppressInboxApproval?: boolean;
}

/** 权限管理器的最小端口（只依赖主链实际调用的一个方法） */
export interface ToolPermissionPort {
  checkPermissionForTool(
    name: string,
    input?: Record<string, unknown>,
    context?: ToolAuthorizeContext
  ): Promise<ToolPermissionPortResult>;
  /**
   * Q3（2026-11-28）：实例当前权限档（`PermissionManager.getMode()`）。
   *
   * 执行层据此把「工具内 `requireApproval`」按档分派（`bypass` ⇒ 直接执行、
   * `dontAsk` ⇒ 不建卡直接拒绝）。缺省 ⇒ 无法判定，保持既有行为（提交审批卡）。
   */
  getMode?(): PermissionMode;
}

/** `checkPermissionForTool` 的返回结构（与 `PermissionManager` 实现逐字段对齐） */
export interface ToolPermissionPortResult {
  allowed: boolean;
  decision?: { behavior: string; reason?: string };
  reason?: string;
  submittedToInbox?: boolean;
  commandHash?: string;
  inboxItemId?: string;
  denyInfo?: PermissionDenyInfo;
  /** P3（2026-11-07）：会话权限档自动放行（非用户逐条批准） */
  autoApproved?: boolean;
  /** 同上：来源编码（`permission-mode:bypass` 等） */
  approvalSource?: string;
}

/** 归一后的授权结论（调用方只认这一个 DTO） */
export type AuthorizeOutcome =
  | {
      allowed: true;
      reason?: string;
      /** P3（2026-11-07，方案 §2.3-4）：本次放行由会话权限档自动完成 */
      autoApproved?: boolean;
      approvalSource?: string;
    }
  | {
      allowed: false;
      kind: 'ask';
      reason: string;
      /** 审批卡片是否已由权限层提交到 Inbox */
      submittedToInbox: boolean;
      inboxItemId?: string;
      commandHash?: string;
      denyInfo?: PermissionDenyInfo;
    }
  | {
      allowed: false;
      kind: 'deny';
      reason: string;
      denyInfo?: PermissionDenyInfo;
    };

/** 一次授权请求 */
export interface AuthorizeToolCallRequest {
  toolName: string;
  args: Record<string, unknown>;
  context?: ToolAuthorizeContext;
}

/**
 * 执行一次工具授权判定（**唯一入口**）。
 *
 * 语义约定：`allowed:false` + `kind:'ask'` ⇒ 调用方**不得执行工具**，
 * 只能把「等待批准」如实回传给上层（审批卡由权限层提交）。
 */
export async function authorizeToolCall(
  port: ToolPermissionPort,
  request: AuthorizeToolCallRequest
): Promise<AuthorizeOutcome> {
  // Plan Mode 只读边界是硬 deny：先于规则/钩子/权限档判定，任何 allow 面不得绕过（TG01）。
  const planMode = checkPlanModeToolAccess({
    ...(request.context?.workMode
      ? { workMode: request.context.workMode }
      : {}),
    toolName: request.toolName,
    args: request.args,
    ...(request.context?.tool
      ? { tool: request.context.tool as PlanModeToolLike }
      : {}),
  });
  if (!planMode.allowed) {
    return {
      allowed: false,
      kind: 'deny',
      reason: planMode.reason,
      denyInfo: planMode.denyInfo,
    };
  }

  const result = await port.checkPermissionForTool(
    request.toolName,
    request.args,
    request.context
  );

  if (result.allowed) {
    return {
      allowed: true,
      ...(result.reason ? { reason: result.reason } : {}),
      // P3（2026-11-07）：把「自动放行」来源透传给执行侧（日志/展示要能区分用户批准）
      ...(result.autoApproved
        ? {
            autoApproved: true,
            ...(result.approvalSource
              ? { approvalSource: result.approvalSource }
              : {}),
          }
        : {}),
    };
  }

  const reason =
    result.reason ||
    result.decision?.reason ||
    'Tool execution not allowed';

  if (result.decision?.behavior === 'ask') {
    return {
      allowed: false,
      kind: 'ask',
      reason,
      submittedToInbox: result.submittedToInbox === true,
      ...(result.inboxItemId ? { inboxItemId: result.inboxItemId } : {}),
      ...(result.commandHash ? { commandHash: result.commandHash } : {}),
      ...(result.denyInfo ? { denyInfo: result.denyInfo } : {}),
    };
  }

  return {
    allowed: false,
    kind: 'deny',
    reason,
    ...(result.denyInfo ? { denyInfo: result.denyInfo } : {}),
  };
}
