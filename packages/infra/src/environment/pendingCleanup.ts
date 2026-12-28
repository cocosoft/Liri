/**
 * 数据目录迁移后的**旧目录清理**（P3，2026-12-05）。
 *
 * 为什么不立即删除：迁移完成时进程仍持有旧目录的 DB / 日志 / 缓存句柄，
 * 立即删除会破坏运行中的应用；且 `settings.json` 必须留在**启动读取位置**
 * （默认 home），否则下次启动丢失 `dataDirectory` 设置。
 *
 * 口径：
 *   - 迁移成功且用户显式勾选 ⇒ 在新目录写 `.pending-cleanup.json`（只记 oldDir）；
 *   - **下次启动**应用 override 后执行清理：只删旧目录内容，保留
 *     `settings.json` / `.env` / 目录本身（可继续作为启动配置来源）；
 *   - 清理失败保留标记，下次启动重试；成功后删除标记。
 */

import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join, resolve } from 'path';
import { getLogger } from '@openliri/kernel/loggerFacade';
import { isPathWithin, resolvePyappHome } from './paths';

const logger = getLogger('core:paths:pendingCleanup');

/** 标记文件名（位于**新**数据目录根） */
export const PENDING_CLEANUP_MARKER = '.pending-cleanup.json';

/** 旧目录中必须保留的条目（启动仍需读取） */
const PRESERVED_ENTRIES = new Set(['settings.json', '.env']);

export interface PendingCleanupMarker {
  oldDir: string;
  scheduledAt: string;
}

export interface ScheduleCleanupResult {
  ok: boolean;
  error?: string;
}

export interface RunCleanupResult {
  oldDir: string;
  removed: number;
  errors: string[];
}

function markerPath(home: string = resolvePyappHome()): string {
  return join(home, PENDING_CLEANUP_MARKER);
}

/** 文件系统根（禁止作为 oldDir 删除目标） */
function isFilesystemRoot(dir: string): boolean {
  const r = resolve(dir);
  return r === '/' || /^[A-Za-z]:[\\/]?$/.test(r) || r === '\\';
}

/** oldDir 是否可安全清理：绝对路径、不是根、与新 home 不重叠 */
function validateOldDir(
  oldDir: string,
  home: string
): { ok: true } | { ok: false; error: string } {
  const old = resolve(oldDir);
  const newHome = resolve(home);
  if (!old) return { ok: false, error: '旧目录为空' };
  if (isFilesystemRoot(old))
    return { ok: false, error: '拒绝清理文件系统根目录' };
  if (old === newHome) return { ok: false, error: '旧目录与新目录相同' };
  if (isPathWithin(old, newHome) || isPathWithin(newHome, old)) {
    return { ok: false, error: '新旧目录存在包含关系，拒绝清理' };
  }
  return { ok: true };
}

/**
 * 登记"下次启动清理旧目录"。
 *
 * @param oldDir 迁移源目录（当前生效数据目录）
 */
export function scheduleOldDataDirCleanup(
  oldDir: string
): ScheduleCleanupResult {
  const home = resolvePyappHome();
  const checked = validateOldDir(oldDir, home);
  if (!checked.ok) return { ok: false, error: checked.error };

  try {
    const marker: PendingCleanupMarker = {
      oldDir: resolve(oldDir),
      scheduledAt: new Date().toISOString(),
    };
    writeFileSync(markerPath(home), JSON.stringify(marker, null, 2), 'utf-8');
    logger.info('已登记旧数据目录清理（下次启动执行）', {
      oldDir: marker.oldDir,
    });
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('旧数据目录清理登记失败', { oldDir, error: message });
    return { ok: false, error: message };
  }
}

/**
 * 立即清理旧目录（复用同一安全口径）。
 *
 * 与 {@link runPendingDataDirCleanup} 的差别：不发标记、不等重启；用于用户在设置页
 * 显式选择"立即清理"。运行中的文件可能删除失败 ⇒ 调用方应把 `errors` 如实展示，
 * 并可回退到"下次启动清理"。
 */
export function cleanupOldDataDirNow(oldDir: string): RunCleanupResult {
  const home = resolvePyappHome();
  const checked = validateOldDir(oldDir, home);
  if (!checked.ok) {
    return { oldDir: resolve(oldDir), removed: 0, errors: [checked.error] };
  }

  const result = cleanupDirContents(resolve(oldDir), home);
  // 已登记过延迟清理且本次成功 ⇒ 消费掉标记，避免下次启动重复执行
  if (result.errors.length === 0) {
    const path = markerPath(home);
    try {
      const marker = JSON.parse(
        readFileSync(path, 'utf-8')
      ) as PendingCleanupMarker;
      if (
        typeof marker.oldDir === 'string' &&
        resolve(marker.oldDir) === resolve(oldDir)
      ) {
        safeUnlink(path);
      }
    } catch {
      /* @ignore-catch — 无标记 / 解析失败：无需消费 */
    }
  }
  return result;
}

/**
 * 启动期执行待清理任务（幂等）。
 *
 * @returns 执行结果；无待清理标记 ⇒ `null`
 */
export function runPendingDataDirCleanup(): RunCleanupResult | null {
  const home = resolvePyappHome();
  const path = markerPath(home);
  if (!existsSync(path)) return null;

  let marker: PendingCleanupMarker;
  try {
    marker = JSON.parse(readFileSync(path, 'utf-8')) as PendingCleanupMarker;
  } catch (err) {
    logger.warn('待清理标记解析失败，已移除标记', {
      error: err instanceof Error ? err.message : String(err),
    });
    safeUnlink(path);
    return null;
  }

  const oldDir =
    typeof marker.oldDir === 'string' ? resolve(marker.oldDir) : '';
  const checked = validateOldDir(oldDir, home);
  if (!checked.ok) {
    logger.warn('待清理标记不合法，已跳过并移除标记', {
      oldDir,
      error: checked.error,
    });
    safeUnlink(path);
    return null;
  }

  const result = cleanupDirContents(oldDir, home);
  if (!existsSync(oldDir)) {
    safeUnlink(path);
    return result;
  }

  if (result.errors.length === 0) {
    safeUnlink(path);
    logger.info('旧数据目录已清理（保留 settings.json / .env）', {
      oldDir,
      removed: result.removed,
    });
  } else {
    logger.warn('旧数据目录清理未完成（下次启动重试）', {
      oldDir,
      removed: result.removed,
      errors: result.errors.slice(0, 5),
    });
  }

  return result;
}

/** 清理目录内容（新旧目录同尺寸副本才删；保留 settings.json / .env） */
function cleanupDirContents(oldDir: string, home: string): RunCleanupResult {
  const result: RunCleanupResult = { oldDir, removed: 0, errors: [] };
  if (!existsSync(oldDir)) return result;

  let entries;
  try {
    entries = readdirSync(oldDir, { withFileTypes: true });
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    return result;
  }

  for (const entry of entries) {
    if (PRESERVED_ENTRIES.has(entry.name)) continue;
    cleanupMigratedEntry(
      join(oldDir, entry.name),
      join(home, entry.name),
      result
    );
  }
  return result;
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* @ignore-catch — 标记清理失败不影响主流程 */
  }
}

/**
 * 只删除"新目录已有同尺寸副本"的旧文件（P3 安全口径）。
 *
 * - 新目录没有对应文件 ⇒ **保留**（迁移时可能因已存在而跳过，删了会丢数据）；
 * - 尺寸不一致 ⇒ **保留**（内容可能不同）；
 * - 符号链接一律保留（不跟随）。
 * 目录递归处理后，空目录一并移除。
 */
function cleanupMigratedEntry(
  oldPath: string,
  newPath: string,
  result: RunCleanupResult
): void {
  let entry;
  try {
    entry = lstatSync(oldPath);
  } catch (err) {
    result.errors.push(`${oldPath}: ${(err as Error).message}`);
    return;
  }
  if (entry.isSymbolicLink()) return;

  if (entry.isDirectory()) {
    let children: string[];
    try {
      children = readdirSync(oldPath);
    } catch (err) {
      result.errors.push(`${oldPath}: ${(err as Error).message}`);
      return;
    }
    for (const name of children) {
      cleanupMigratedEntry(join(oldPath, name), join(newPath, name), result);
    }
    try {
      // 仅在已空时移除（非递归，避免误删保留项）
      if (readdirSync(oldPath).length === 0) rmdirSync(oldPath);
    } catch {
      /* @ignore-catch — 目录非空 / 占用：保留 */
    }
    return;
  }

  if (!entry.isFile()) return;
  if (!existsSync(newPath)) return;
  try {
    const newStat = statSync(newPath);
    if (!newStat.isFile() || newStat.size !== entry.size) return;
    unlinkSync(oldPath);
    result.removed += 1;
  } catch (err) {
    result.errors.push(`${oldPath}: ${(err as Error).message}`);
  }
}
