/**
 * AutoDream分布式锁模块
 * 防止多进程同时执行内存整合
 */

import {
  mkdir,
  readFile,
  readdir,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'fs/promises';
import { join } from 'path';
import { KERNEL_SESSIONS_DIR_NAME } from '../../constants/index.js';
import { existsSync } from 'fs';
import type { Dirent } from 'fs';
import { resolveDataDir, resolveMemoryDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error/handleError';

const logger = getLogger('ConsolidationLock');

const LOCK_FILE = '.consolidate-lock';
const HOLDER_STALE_MS = 60 * 60 * 1000;

let autoMemPath: string | null = null;

export function setAutoMemPath(path: string): void {
  autoMemPath = path;
}

export function getAutoMemPath(): string {
  if (!autoMemPath) {
    autoMemPath = resolveMemoryDir();
  }
  return autoMemPath;
}

function lockPath(): string {
  return join(getAutoMemPath(), LOCK_FILE);
}

export async function readLastConsolidatedAt(): Promise<number> {
  try {
    const s = await stat(lockPath());
    return s.mtimeMs;
  } catch (err) {
    // KB-LOCK-STAT-LOG（2026-08-29）：stat 失败除 ENOENT（从未整合）外静默返回 0
    // → 语义变成"从未整合过"，可能触发不必要全量整合且无排查线索
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    logger.warn('读取整合时间失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    void handleError(err, {
      module: 'chronos:lock',
      action: 'isProcessRunning',
    });
    return false;
  }
}

export async function tryAcquireConsolidationLock(): Promise<number | null> {
  const path = lockPath();

  let mtimeMs: number | undefined;
  let holderPid: number | undefined;

  try {
    const [s, raw] = await Promise.all([stat(path), readFile(path, 'utf8')]);
    mtimeMs = s.mtimeMs;
    const parsed = parseInt(raw.trim(), 10);
    holderPid = Number.isFinite(parsed) ? parsed : undefined;
  } catch (err) {
    // @ignore-catch — 无既有锁文件/锁读取失败时按首次获取处理
  }

  if (mtimeMs !== undefined && Date.now() - mtimeMs < HOLDER_STALE_MS) {
    if (holderPid !== undefined && isProcessRunning(holderPid)) {
      logger.info('整合锁被活动进程持有', {
        pid: holderPid,
        mtimeSec: Math.round((Date.now() - mtimeMs) / 1000),
      });
      return null;
    }
  }

  await mkdir(getAutoMemPath(), { recursive: true });
  await writeFile(path, String(process.pid));

  let verify: string;
  try {
    verify = await readFile(path, 'utf8');
  } catch (err) {
    // KB-LOCK-VERIFY-LOG（2026-08-29）：锁写入后验证读取失败静默 return null
    // → "获取锁失败"，但刚 writeFile 成功，错误无日志（与 rollback 的 handleError 不一致）
    logger.warn('整合锁验证读取失败，视为未获取', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (parseInt(verify.trim(), 10) !== process.pid) return null;

  return mtimeMs ?? 0;
}

export async function rollbackConsolidationLock(
  priorMtime: number
): Promise<void> {
  const path = lockPath();
  try {
    if (priorMtime === 0) {
      await unlink(path);
      return;
    }
    await writeFile(path, '');
    const t = priorMtime / 1000;
    await utimes(path, t, t);
  } catch (e: unknown) {
    void handleError(e, { module: 'chronos:lock', action: 'rollbackLock' });
    logger.warn('整合锁回滚失败', {
      error: (e as Error).message,
    });
  }
}

/**
 * 列出 `sinceMs` 之后被触碰的内核会话 id。
 *
 * 会话事实源为 `<dataDir>/session-kernel/s_<encodedId>/`；任一非隐藏文件 mtime 晚于基准
 * 即视为触碰，跳过 `.trash` 等非会话目录。
 */
export async function listSessionsTouchedSince(
  sinceMs: number
): Promise<string[]> {
  const kernelRoot = join(resolveDataDir(), KERNEL_SESSIONS_DIR_NAME);
  const candidates: string[] = [];

  let entries: Dirent[];
  try {
    entries = await readdir(kernelRoot, { withFileTypes: true });
  } catch {
    // @ignore-catch — 内核会话根不存在时按无候选返回 []
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('s_')) continue;
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(entry.name.slice(2));
    } catch {
      // @ignore-catch — 会话目录名解码失败时跳过该条目
      continue;
    }
    const sessionPath = join(kernelRoot, entry.name);
    let files: Dirent[];
    try {
      files = await readdir(sessionPath, { withFileTypes: true });
    } catch {
      // @ignore-catch — 会话目录不可读时跳过
      continue;
    }
    let touched = false;
    for (const file of files) {
      if (!file.isFile() || file.name.startsWith('.')) continue;
      try {
        const s = await stat(join(sessionPath, file.name));
        if (s.mtimeMs > sinceMs) {
          touched = true;
          break;
        }
      } catch {
        // @ignore-catch — 会话文件在读取前被删除/切换，跳过
      }
    }
    if (touched) candidates.push(sessionId);
  }

  candidates.sort();
  return candidates;
}
export async function recordConsolidation(): Promise<void> {
  try {
    await mkdir(getAutoMemPath(), { recursive: true });
    await writeFile(lockPath(), String(process.pid));
  } catch (e: unknown) {
    void handleError(e, {
      module: 'chronos:lock',
      action: 'recordConsolidation',
    });
    logger.warn('记录整合时间写入失败', { error: (e as Error).message });
  }
}
