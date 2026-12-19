/**
 * 审批卡「风险级 + 工作区内外」徽标的文案与样式契约（2026-12-19 · P0 默认安全）。
 *
 * 唯一事实源：风险级来自后端 `metadata.risk`（`RiskClass` 枚举字符串），
 * 工作区标记来自 `metadata.workspaceMarker`（`inside|outside|no-workspace`）。
 * `InboxBlock` 与 `PendingApprovalsPanel` 共用本模块，禁止各写一套映射。
 */

export const APPROVAL_RISK_LABEL_KEYS: Record<string, string> = {
  read: "chat.inboxRiskRead",
  write: "chat.inboxRiskWrite",
  shell: "chat.inboxRiskShell",
  external: "chat.inboxRiskExternal",
  undeclared: "chat.inboxRiskUndeclared",
  discuss: "chat.inboxRiskDiscuss",
};

export const APPROVAL_WORKSPACE_LABEL_KEYS: Record<string, string> = {
  inside: "chat.inboxWorkspaceInside",
  outside: "chat.inboxWorkspaceOutside",
  "no-workspace": "chat.inboxWorkspaceNoWorkspace",
};

/** 需要醒目提示的风险级（命令执行 / 外部副作用 / 未声明） */
const HIGH_RISK = new Set(["shell", "external", "undeclared"]);

export function isHighRiskApproval(risk?: string): boolean {
  return risk !== undefined && HIGH_RISK.has(risk);
}

/** 工作区标记是否属于「界外 / 未知」（用醒目色） */
export function isOutsideWorkspaceMarker(
  marker?: "inside" | "outside" | "no-workspace",
): boolean {
  return marker === "outside" || marker === "no-workspace";
}
