/**
 * Windows Bash / PowerShell 共享沙箱辅助（Task 5）：
 * - 统一 TEMP/TMP/TMPDIR 指向受管临时目录
 * - 将 Low 完整性/icacls 失败转成结构化 safety_blocked/env_unavailable
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ShellFailureKind } from './shellContract';

/**
 * 每次沙箱 shell 运行使用**专用叶子临时目录**，而不是共享的 `%TEMP%` 根或整个受管 temp 目录：
 * 只对叶子打 Low 标签，避免 icacls 对整棵 Temp 树递归传播（120s 超时）与授权面过大。
 */
export function resolveWindowsSandboxTempDir(
  pid: number = process.pid
): string {
  return join(tmpdir(), `liri-sandbox-${pid}`);
}

export function buildWindowsShellSandboxEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid
): NodeJS.ProcessEnv {
  const windowsTemp = resolveWindowsSandboxTempDir(pid);
  try {
    mkdirSync(windowsTemp, { recursive: true });
  } catch {
    // @ignore-catch 建不出临时目录不致命：命令仍可执行，只是写 TEMP 时会被 MIC 拒绝
  }
  return {
    ...baseEnv,
    TEMP: windowsTemp,
    TMP: windowsTemp,
    TMPDIR: windowsTemp,
  };
}

export const resolveWindowsShellTempEnv = buildWindowsShellSandboxEnv;

export interface WindowsSandboxFailureClassification {
  failureKind: ShellFailureKind;
  code: string;
  message: string;
}

export function classifyWindowsSandboxFailure(
  rawMessage: string
): WindowsSandboxFailureClassification {
  const text = String(rawMessage ?? '');
  const lower = text.toLowerCase();
  const lowIntegrity =
    lower.includes('low mandatory') ||
    lower.includes('low 完整性') ||
    text.includes('完整性') ||
    /(?:low|label|mandatory|标签)[\s\S]{0,40}integrity|integrity[\s\S]{0,40}(?:low|label|mandatory|标签)/i.test(
      text
    );
  if (lowIntegrity) {
    return {
      failureKind: 'sandbox_integrity_blocked',
      code: 'windows_sandbox_integrity_low',
      message:
        '工作区/目标目录残留 Low 完整性标签，写隔离门已 fail-closed 拒绝。' +
        '请在 Medium/High 终端执行 icacls "<dir>" /setintegritylevel (OI)(CI)Medium 修复后重试。',
    };
  }
  if (lower.includes('icacls') || lower.includes('access is denied')) {
    return {
      failureKind: 'env_unavailable',
      code: 'windows_sandbox_grant_failed',
      message:
        'Windows 沙箱授权失败（icacls/完整性标签不可读或无法设置）。' +
        '可操作修复：在当前用户终端手动检查 icacls "<dir>" 与完整性级别，修复后重试；不要绕过隔离执行。',
    };
  }
  return {
    failureKind: 'tool_error',
    code: 'windows_sandbox_error',
    message: `Windows 沙箱执行失败：${text || '未知错误'}`,
  };
}
