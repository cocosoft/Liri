/**
 * 审批档位文案与可见性 —— **单一事实源**（批次 5 / C1，2026-11-24；2026-12-02 收敛入口）。
 *
 * 2026-12-02（用户裁定「规则完全外迁 / 只保留审批卡」）：
 * - 审批操作只剩 `InboxBlock` 一个入口（工具卡内联按钮已移除）；
 * - 卡片只展示「本次批准 / 拒绝」，常驻放行统一到「设置 → 自定义规则 → 工具」。
 *
 * 口径：后端仍是档位**唯一来源**（`inbox.options` / `actions`）；本模块只做
 * 「reply 值 → 文案键 / 危险样式 / 是否在卡片展示」的映射，未登记的档位
 * **如实展示**（CS06：不编造、不静默丢弃）。
 */

/** 档位按钮文案 i18n 键（未登记的 reply 回退后端 label，CS06） */
export const INBOX_REPLY_LABEL_KEYS: Record<string, string> = {
  approve: "chat.inboxReplyApprove",
  approve_session: "chat.inboxReplyApproveSession",
  // P2（2026-11-04，§3.3）：本任务都允许（仅长程任务进行中出现）
  approve_task: "chat.inboxReplyApproveTask",
  allowlist_call: "chat.inboxReplyAllowAlways",
  allowlist_tool: "chat.inboxReplyAllowTool",
  // 2026-11-24：本会话内「该工具都允许」（不落持久化规则，会话结束失效）
  allowlist_tool_session: "chat.inboxReplyAllowToolSession",
  // 2026-11-26（用户裁定）：本会话内**整个工具**全部命令都允许（含危险命令，高风险）
  allowlist_tool_session_all: "chat.inboxReplyAllowToolSessionAll",
  allowlist_command: "chat.inboxReplyAllowCommand",
  allowlist_workspace_command: "chat.inboxReplyAllowWorkspaceCommand",
  reject: "chat.inboxReplyReject",
  deny: "chat.inboxReplyReject",
};

/** 拒绝类档位（红色样式） */
export const INBOX_REPLY_DANGER: ReadonlySet<string> = new Set([
  "deny",
  "reject",
]);

/**
 * 审批档位默认可见性（2026-12-02 用户裁定：**规则完全外迁**）。
 *
 * 口径：
 * - 审批卡**只保留「本次批准 / 拒绝」**，不提供任何免审批档位；
 * - 常驻放行统一在「设置 → 自定义规则 → 工具」管理（可审计、可撤销）；
 * - **未登记的新 reply 仍然渲染**（问题卡 / 授权卡的自定义选项，CS06 不静默丢弃）。
 *
 * 约束：后端仍是档位唯一来源；前端只是不把常驻授权塞进一次性决策里。
 */

/** 始终可见的主档位：本次批准 / 拒绝 */
const INBOX_REPLY_ALWAYS_VISIBLE: ReadonlySet<string> = new Set([
  "approve",
  "deny",
  "reject",
]);

/** 已知的「常驻 / 宽范围放行」档位 —— 审批卡不再展示（仅设置页可管理等价规则） */
const INBOX_REPLY_HIDDEN_ON_CARD: ReadonlySet<string> = new Set([
  "approve_session",
  "approve_task",
  "allowlist_call",
  "allowlist_tool",
  "allowlist_tool_session",
  "allowlist_tool_session_all",
  "allowlist_command",
  "allowlist_workspace_command",
]);

/** 审批卡是否应展示该 reply（未登记的 reply 一律展示） */
export function isInboxReplyVisibleOnCard(reply: string): boolean {
  if (INBOX_REPLY_ALWAYS_VISIBLE.has(reply)) return true;
  if (INBOX_REPLY_HIDDEN_ON_CARD.has(reply)) return false;
  return !reply.startsWith("allowlist_");
}

/** 是否放行类档位（批准 / 白名单 — 用于"已处理"提示与续跑判定） */
export function isInboxReplyApproveLike(reply: string): boolean {
  return (
    reply === "approve" ||
    reply.startsWith("allowlist_") ||
    reply === "approve_session" ||
    reply === "approve_task"
  );
}
