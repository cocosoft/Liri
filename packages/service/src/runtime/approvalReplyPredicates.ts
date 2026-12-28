// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 审批回复档位谓词（2026-12-27，自 `inboxApproval.ts` 抽出以守 R04-001 2000 行上限）。
 * 仅做回复值/选项值判定，无状态；`inboxApproval.ts` 导入后保持原有调用点不变。
 */
export function isAllowlistReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_tool' ||
    selectedOption === 'allowlist_tool' ||
    reply === 'allowlist_command' ||
    selectedOption === 'allowlist_command'
  );
}

/** PR-2：「本会话都允许」——放行缓存记录不过期，随会话生命周期清除 */
export function isSessionScopeReply(
  reply: string,
  selectedOption?: string
): boolean {
  return reply === 'approve_session' || selectedOption === 'approve_session';
}

/** PR-2：「始终允许」——持久化为「工具 + 参数指纹」规则（重启后仍生效） */
export function isFingerprintAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return reply === 'allowlist_call' || selectedOption === 'allowlist_call';
}

/** G3：「本工作区永久信任」——精确命令 + 工作区作用域（仅命令类审批卡下发该档） */
export function isWorkspaceCommandAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_workspace_command' ||
    selectedOption === 'allowlist_workspace_command'
  );
}

/**
 * 2026-11-24：「本会话内该工具都允许」——按**工具名**放行（内存，随会话清理）。
 *
 * 与 `approve_session` 的区别：后者按命令哈希放行（同一条命令不再重复问），
 * 本档位覆盖本会话内该工具的**所有**命令 —— 模型连续换写法探测时只批一次。
 * 不写持久化规则；硬拦截（危险命令 / 路径 / 沙箱）仍在执行层逐条生效。
 */
export function isSessionToolAllowReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_tool_session' ||
    selectedOption === 'allowlist_tool_session'
  );
}

/**
 * 2026-11-26（用户裁定）：**显式高风险档** —— 本会话内该工具的**全部**命令都放行
 * （含危险命令 / 内联代码；仅内存、随会话清理，不落持久化规则）。
 *
 * 与 `allowlist_tool_session`（只放行只读 + 同前缀命令）的区别就在这里：
 * 后者对 `python -c …` 这类命令不可兑现，故两者并存、文案区分「高风险」。
 */
export function isSessionToolAllowAllReply(
  reply: string,
  selectedOption?: string
): boolean {
  return (
    reply === 'allowlist_tool_session_all' ||
    selectedOption === 'allowlist_tool_session_all'
  );
}
