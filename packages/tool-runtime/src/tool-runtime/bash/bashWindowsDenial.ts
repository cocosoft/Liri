/**
 * Windows bash 写隔离拒绝报文判据（从 bashWindowsSandbox 外移，控制单文件行数）。
 */

/**
 * 强证据：带路径 / 系统调用 / Errno 的拒绝报文 —— 与"是谁写的"无关，脚本内部写失败也能识别。
 */
const STRONG_ACCESS_DENIED_RE =
  /access to the path [^\r\n]* is denied|(?:EPERM|EACCES)\b[^\r\n]*(?:open|write|mkdir|rename|unlink|copy|access)|PermissionError:\s*\[Errno 13\]|UnauthorizedAccessException[^\r\n]*[A-Za-z]:[\\/]/i;

/** 弱证据：只出现「拒绝访问」措辞；测试日志/业务错误也可能包含，需结合命令文本判定 */
const WEAK_ACCESS_DENIED_RE = /access is denied|permission denied|拒绝访问/i;

/**
 * 命令自身是否含**写意图**（弱证据的上下文校验）。
 *
 * 真机（`session_mxa7h10r0a91d1ba17`）：`bun test tests/governance` 测试全部通过
 * （exit 0），但测试日志里出现了「拒绝访问」措辞 ⇒ 旧判据把**成功的测试**改判成
 * "写被沙箱拒绝"，模型收到假失败。
 */
const WRITE_INTENT_RE =
  /(?:^|[\s;&|(])(?:mkdir|md|rmdir|rd|del|erase|copy|xcopy|robocopy|move|ren|rename|new-item|set-content|add-content|out-file|remove-item|copy-item|move-item|rename-item|tee|touch|cp|mv|rm)\b|(?:^|[^0-9&])>{1,2}\s*(?!&|nul\b)|(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlinkSync|unlink|rmSync|rmdirSync|mkdirSync|write_text|write_bytes)\s*\(/i;

/**
 * 输出里是否出现「拒绝访问」类信号（写隔离确实生效时的典型报错）。
 *
 * 与 `tools/CodeRunner/WindowsSandboxRunner.classifyWinSandboxDenial` 同一组关键词；
 * 不直接复用是因为那个模块会连带 `CrossPlatformRunner`（bun RPC 栈）进 bash 执行路径。
 *
 * @param command 本次执行的命令文本（可选）。提供时，**弱证据**（裸「拒绝访问」措辞）
 *   必须同时满足"命令含写意图"；强证据（路径/EPERM/Errno 13）不受此限。
 *   未提供时保持旧行为（fail-safe），供未接线命令文本的调用方使用。
 */
export function isWindowsAccessDenied(
  text: string | undefined,
  command?: string
): boolean {
  if (!text) return false;
  if (STRONG_ACCESS_DENIED_RE.test(text)) return true;
  if (!WEAK_ACCESS_DENIED_RE.test(text)) return false;
  if (command === undefined) return true;
  return WRITE_INTENT_RE.test(command);
}

/**
 * 「**退出码为 0，但写操作被沙箱拒绝**」的判据（2026-11-28，bash / powershell **同源**）。
 *
 * 背景（11-26 盘点 §7.10）：写隔离的拒绝只体现在 **stderr**，而退出码由 shell / `pwsh` 的
 * **最后一条语句**决定 —— `mkdir <越界> 2>/dev/null; echo ok`、
 * `New-Item … | Out-Null; "ok"` 都会把失败洗成 `exitCode=0`。若不据此改判，
 * "越界写被拒"会被报成成功 ⇒ 模型/用户基于假事实继续（与 CS04 同类危害）。
 *
 * 只对**非只读**命令（`sandboxRequired`，与执行门控同源）生效：只读命令在 Windows 上
 * 也可能因普通权限打印 `Access is denied`，据此改判会误伤。
 */
export function isWriteDeniedWithZeroExit(input: {
  /** 与 `BashExecInput.sandboxRequired` / `PowerShellRunInput.sandboxRequired` 同源 */
  sandboxRequired: boolean;
  exitCode: number | null | undefined;
  stderr: string | undefined;
  /** 是否运行在 Windows Low IL 写隔离内 */
  windowsLowIl: boolean;
  /**
   * 本次执行的命令文本（可选）。提供时用于区分"命令自身写被拒"与
   * "命令输出里恰好包含拒绝访问措辞"（后者不得改判成功为失败）。
   */
  command?: string;
}): boolean {
  return (
    input.sandboxRequired &&
    input.exitCode === 0 &&
    input.windowsLowIl &&
    isWindowsAccessDenied(input.stderr, input.command)
  );
}
