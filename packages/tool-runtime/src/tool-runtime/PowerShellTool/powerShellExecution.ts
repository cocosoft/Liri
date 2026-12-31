/**
 * PowerShell 执行辅助（Task 4 文件拆分）：工作目录解析与沙箱内安全删除判据。
 */
import * as path from 'path';
import { realpathSync, existsSync } from 'fs';

/**
 * 方案三（P0-3）：判断是否为「项目沙箱内的安全删除」。
 * 放行条件（3b 安全约束）：
 *  - 命令为删除类（del / Remove-Item / ri / rm / erase）
 *  - 目标解析后真实路径（realpath）仍在工作目录（项目沙箱）内，阻断符号链接逃逸
 *  - 目标文件名以 `_` 或 `~$` 前缀（临时脚本/Office 锁文件）
 *  - 拒绝通配符 / `.` / `..`（不允许整目录删除）
 */
export function isSandboxSafeDelete(
  command: string,
  workingDirectory: string
): boolean {
  const lower = command.toLowerCase();
  const isDelete =
    /(^|[\s;|&])del(\s|\/)/.test(lower) ||
    /(^|[\s;|&])remove-item(\s|-)/.test(lower) ||
    /(^|[\s;|&])ri(\s|-)/.test(lower) ||
    /(^|[\s;|&])rm(\s|-)/.test(lower) ||
    /(^|[\s;|&])erase(\s)/.test(lower);
  if (!isDelete) return false;

  const quoted = command.match(/["']([^"']+)["']/);
  const tokens = command.split(/\s+/).filter(Boolean);
  const target = (quoted?.[1] ?? tokens[tokens.length - 1]).trim();
  if (!target || target.includes('*') || target === '.' || target === '..') {
    return false;
  }

  try {
    const abs = path.resolve(workingDirectory, target);
    if (!existsSync(abs)) return false;
    const realAbs = realpathSync(abs);
    const realCwd = realpathSync(workingDirectory);
    const inside =
      realAbs.startsWith(realCwd + '\\') || realAbs.startsWith(realCwd + '/');
    if (!inside) return false;
    const name = path.basename(realAbs);
    return name.startsWith('_') || name.startsWith('~$');
  } catch {
    return false;
  }
}

/**
 * 解析 PowerShell 的工作目录（2026-11-07 真机缺陷修复）。
 */
export function resolvePowerShellWorkingDirectory(
  inputWorkingDirectory: string | undefined,
  contextCwd: string | undefined
): string {
  return inputWorkingDirectory || contextCwd || process.cwd();
}

/**
 * 从（可能不完整的）context 取 cwd。
 */
export function contextCwdOf(context: unknown): string | undefined {
  const ctx = context as { options?: { cwd?: string } } | undefined;
  return ctx?.options?.cwd;
}
