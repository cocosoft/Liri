/**
 * Windows Bash / PowerShell 共享沙箱辅助（Task 5）：
 * - 统一 TEMP/TMP/TMPDIR 指向受管临时目录
 * - 将 Low 完整性/icacls 失败转成结构化 safety_blocked/env_unavailable
 */
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ShellFailureKind } from './shellContract';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const WINDOWS_SANDBOX_TEMP_PREFIX = 'liri-sandbox-';
const WINDOWS_SANDBOX_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 每次沙箱 shell 运行使用**专用叶子临时目录**，而不是共享的 `%TEMP%` 根或整个受管 temp 目录：
 * 只对叶子打 Low 标签，避免 icacls 对整棵 Temp 树递归传播（120s 超时）与授权面过大。
 */
export function resolveWindowsSandboxTempDir(
  pid: number = process.pid
): string {
  return join(tmpdir(), `${WINDOWS_SANDBOX_TEMP_PREFIX}${pid}`);
}

/**
 * 清理历史遗留的 `liri-sandbox-<pid>` 叶子临时目录：
 * - 只处理当前 OS 临时根下的目录（不递归跟随 symlink）；
 * - 跳过当前进程目录；
 * - 仅清理超过 maxAge（默认 24h）的目录，避免误删并发进程正在使用的叶子。
 */
export function cleanupStaleWindowsSandboxTempDirs(
  options: {
    baseTmp?: string;
    maxAgeMs?: number;
    nowMs?: number;
  } = {}
): string[] {
  const base = resolve(options.baseTmp ?? tmpdir());
  const maxAgeMs = options.maxAgeMs ?? WINDOWS_SANDBOX_TEMP_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const currentName = `${WINDOWS_SANDBOX_TEMP_PREFIX}${process.pid}`;
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    // @ignore-catch 临时根不可读 ⇒ 不做清理（不阻断调用方）
    return removed;
  }
  for (const name of entries) {
    if (!name.startsWith(WINDOWS_SANDBOX_TEMP_PREFIX)) continue;
    if (name === currentName) continue;
    const full = resolve(join(base, name));
    try {
      const stat = lstatSync(full);
      if (!stat.isDirectory()) continue;
      if (nowMs - stat.mtimeMs < maxAgeMs) continue;
      rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      // @ignore-catch 已消失/被并发删除/权限不足 ⇒ 留待下次清理
    }
  }
  return removed;
}

export function buildWindowsShellSandboxEnv(
  baseEnv: NodeJS.ProcessEnv = readUtilEnvSnapshot(),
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
