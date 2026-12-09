// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 沙箱初始化拒绝的**结构化识别**（2026-12-06，会话 `session_mxbt7dyl9a56812e89`）。
 *
 * 真机 `dir | head -3` 在沙箱完整性标签自检失败时被拒绝，执行层抛出 `AppError`，
 * 其 `code` 是 `G1A_WIN_INTEGRITY_BLOCKED`（字符串）。旧 BashTool 把 `error.code`
 * 直接当退出码打印（「退出码: G1A_WIN_INTEGRITY_BLOCKED」），并归 `tool_error`。
 *
 * 本函数只认**结构化错误码前缀**（不解析文案），供 bash / powershell 共用。
 */
export function isSandboxInitDeniedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    /^G1A_/.test((error as { code: string }).code)
  );
}
