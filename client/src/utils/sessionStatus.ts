/**
 * #23（2026-10-30）：会话列表呈现用的纯函数（状态徽标 / 空会话判定）。
 *
 * 背景（真机）：磁盘 32 个会话中 18 个 `paused`、11 个 `error`，但列表里**没有任何标记**
 * —— 原因是后端 `GET /v1/sessions` 只投影内存态、且 `mapSessionStatusToState` 缺
 * `error` 映射，状态在接口层就已丢失。后端补齐 `status` 后，前端集中在这里做
 * 「取值 → 呈现」的纯映射，避免徽标文案/色调散落在组件里各写一套。
 */
import type { SessionStatus } from "../types";
import { SESSION_STATUS } from "@shared/types/status-types";

/** 徽标色调：`warning` = 可恢复的中断；`danger` = 本轮出错未完成 */
export type SessionStatusTone = "warning" | "danger";

export interface SessionStatusBadge {
  tone: SessionStatusTone;
  /** 徽标短文案（列表项内直接显示） */
  labelKey: string;
  /** 列表行内使用的更短文案（2026-12-07：减少对标题宽度的挤占） */
  shortLabelKey?: string;
  /** 悬停/无障碍提示（说明发生了什么，不暴露内部错误细节） */
  hintKey: string;
  /**
   * A6（2026-12-02）：**真实原因摘要**（i18n key）。
   *
   * 来自后端持久化标记（`metadata.crashRecovery` / `statusReconcile`）；
   * 缺失 ⇒ 只有通用 `hintKey`（不猜原因）。
   */
  reasonKey?: string;
}

/**
 * 需要徽标的状态映射表 —— 只登记「用户必须知道这轮没正常结束」的状态。
 * `active`/`running`/`completed` 等正常态不显示徽标（避免列表噪音）。
 */
const STATUS_BADGES: Partial<Record<SessionStatus, SessionStatusBadge>> = {
  paused: {
    tone: "warning",
    labelKey: "chat.sessionStatusPaused",
    shortLabelKey: "chat.sessionStatusPausedShort",
    hintKey: "chat.sessionStatusPausedHint",
  },
  error: {
    tone: "danger",
    labelKey: "chat.sessionStatusError",
    shortLabelKey: "chat.sessionStatusErrorShort",
    hintKey: "chat.sessionStatusErrorHint",
  },
  // P1-2（2026-11-06）：等待审批 ⇒ 列表可辨（此前该状态恒不出现，用户看不出"卡在等批"）
  requires_action: {
    tone: "warning",
    labelKey: "chat.sessionStatusRequiresAction",
    shortLabelKey: "chat.sessionStatusRequiresActionShort",
    hintKey: "chat.sessionStatusRequiresActionHint",
  },
};

/**
 * 2026-12-02：是否**等待审批**。
 *
 * 唯一判据 = 后端持久化状态 `requires_action`（与侧栏徽标同源）。
 * 浮动栏原用 `hasPendingApproval(messages)` 派生，消息未加载/时序差异会与侧栏不一致。
 */
export function isRequiresAction(status?: string | null): boolean {
  return (
    typeof status === "string" &&
    status.trim() === SESSION_STATUS.REQUIRES_ACTION
  );
}

/**
 * 解析会话状态徽标。
 * @param status 后端 `SessionInfo.status`（可能缺省 —— 老版本后端）
 * @returns 徽标描述；正常态或未知取值返回 null（不渲染徽标）
 */
export function resolveSessionStatusBadge(
  status?: string | null,
): SessionStatusBadge | null {
  if (!status) return null;
  return STATUS_BADGES[status as SessionStatus] ?? null;
}

/**
 * 2026-11-21（真机治理 P1-2 产品决策）：「最近一次审批已过期（未执行）」徽标。
 *
 * 过期后会话状态已收敛为 `active`（卡不可回复），`status` 无法表达该事实
 * ⇒ 依据后端持久化的 `metadata.approvalExpiredAt`（用户重新发言即清除）。
 */
export function resolveApprovalExpiredBadge(): SessionStatusBadge {
  return {
    tone: "warning",
    labelKey: "chat.sessionStatusApprovalExpired",
    shortLabelKey: "chat.sessionStatusApprovalExpiredShort",
    hintKey: "chat.sessionStatusApprovalExpiredHint",
  };
}

/**
 * A6（2026-12-02）：给「已暂停 / 出错」补**真实原因摘要**。
 *
 * 只认后端持久化标记（CS02：结构化标记，不做文案猜测），且按状态配对 ——
 * 避免把崩溃恢复的原因贴到别的状态上：
 * - `error` + `crashRecovery='failed_stale'` ⇒ 上次运行异常终止；
 * - `paused` + `crashRecovery='recovered_paused'` ⇒ 上次运行中断后已按检查点恢复；
 * - `paused` + `statusReconcile='empty_active'` ⇒ 空会话被启动对账纠正为暂停。
 *
 * 其余暂停/出错（如正常收尾失败、budget 挂起）没有原因标记 ⇒ 返回 `undefined`（只显示通用提示）。
 */
function resolveStatusReasonKey(
  status: string | null | undefined,
  session: { crashRecovery?: string; statusReconcile?: string },
): string | undefined {
  if (
    status === SESSION_STATUS.ERROR &&
    session.crashRecovery === "failed_stale"
  ) {
    return "chat.sessionStatusErrorCrashReason";
  }
  if (status === SESSION_STATUS.PAUSED) {
    if (session.crashRecovery === "recovered_paused") {
      return "chat.sessionStatusPausedCrashReason";
    }
    if (session.statusReconcile === "empty_active") {
      return "chat.sessionStatusEmptyActiveReason";
    }
  }
  return undefined;
}

/**
 * 会话列表徽标**唯一入口**：状态徽标优先（`requires_action` = 还有可回复的卡），
 * 其次才看「上次已过期」标记 —— 两者同时成立时不得展示互相矛盾的文案。
 *
 * @param session 至少含 `status` 与 `approvalExpiredAt`（均可能缺省）；
 *   可选 `crashRecovery` / `statusReconcile` 用于补原因摘要（A6）
 */
export function resolveSessionBadge(session: {
  status?: string | null;
  approvalExpiredAt?: number;
  crashRecovery?: string;
  statusReconcile?: string;
}): SessionStatusBadge | null {
  const statusBadge = resolveSessionStatusBadge(session.status);
  if (statusBadge) {
    const reasonKey = resolveStatusReasonKey(session.status, session);
    return reasonKey ? { ...statusBadge, reasonKey } : statusBadge;
  }
  return typeof session.approvalExpiredAt === "number"
    ? resolveApprovalExpiredBadge()
    : null;
}

/**
 * 2026-12-07（P2-1）：异常会话筛选（暂停 / 出错 / 上次审批已过期）。
 *
 * `requires_action` 归入「待审批」单列，不重复计入异常；
 * 审批已过期后状态会收敛为 `active`，只能靠持久化 `approvalExpiredAt` 识别。
 */
export function isAbnormalSession(session: {
  status?: string | null;
  approvalExpiredAt?: number;
}): boolean {
  if (session.status === SESSION_STATUS.REQUIRES_ACTION) return false;
  if (
    session.status === SESSION_STATUS.PAUSED ||
    session.status === SESSION_STATUS.ERROR
  ) {
    return true;
  }
  return typeof session.approvalExpiredAt === "number";
}

/**
 * #30（2026-10-30 遗留收口）：ChatArea 顶部异常会话状态条的唯一判据。
 *
 * 只覆盖 `error` / `paused`（`requires_action` 有审批卡、审批过期有独立徽标）；
 * 文案复用 #23 的徽标映射与 A6 原因摘要（结构化标记，不猜原因）。
 */
export interface AbnormalSessionStatusBar {
  tone: SessionStatusTone;
  titleKey: string;
  summaryKey: string;
}

export function resolveAbnormalSessionStatusBar(session: {
  status?: string | null;
  crashRecovery?: string;
  statusReconcile?: string;
}): AbnormalSessionStatusBar | null {
  if (
    session.status !== SESSION_STATUS.ERROR &&
    session.status !== SESSION_STATUS.PAUSED
  ) {
    return null;
  }
  const badge = resolveSessionBadge(session);
  if (!badge) return null;
  return {
    tone: badge.tone,
    titleKey: badge.labelKey,
    summaryKey: badge.reasonKey ?? badge.hintKey,
  };
}

/**
 * 空会话判定：0 条会话消息。
 *
 * 后端 `messageCount` 已排除工具记录（`countConversationMessages`），故直接以它为判据；
 * 缺字段按 0 处理（与后端缺省一致）。
 */
export function isEmptySession(session: { messageCount?: number }): boolean {
  return (session.messageCount ?? 0) <= 0;
}
