/**
 * Office 多级历史存储（阶段 2，2026-12-25）
 *
 * 目录：`<output>/.office-history/<sessionId>/<timestamp>-<filename>`；
 * 清单：`<output>/.office-history/<sessionId>/manifest.json`
 * （记录操作、前后 sha256、来源会话/轮次标识、变更摘要）。
 *
 * 保留上限按**会话**统计：最多 `OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION` 条且
 * 备份总字节不超过 `OFFICE_HISTORY_MAX_BYTES_PER_SESSION`；超出从最旧条目清理。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { resolveOutputDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/kernel/loggerFacade.js';

const logger = getLogger('doc:history');

export const OFFICE_HISTORY_DIR_NAME = '.office-history';
export const OFFICE_HISTORY_MANIFEST_FILE = 'manifest.json';
export const OFFICE_HISTORY_MANIFEST_VERSION = 1;
export const OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION = 20;
export const OFFICE_HISTORY_MAX_BYTES_PER_SESSION = 256 * 1024 * 1024;

export interface OfficeHistoryEntry {
  id: string;
  timestamp: number;
  sessionId: string;
  targetPath: string;
  fileName: string;
  /** 相对会话目录的备份文件名；新建文件（编辑前不存在）为 `null` */
  backupFile: string | null;
  operation: string;
  label?: string;
  turn?: number;
  toolUseId?: string;
  /** 编辑前 sha256；新建文件为 `null` */
  beforeSha256: string | null;
  afterSha256: string;
  beforeBytes: number;
  afterBytes: number;
  metadata?: Record<string, unknown>;
}

export interface OfficeHistoryManifest {
  version: number;
  entries: OfficeHistoryEntry[];
}

export interface LocatedHistoryEntry {
  entry: OfficeHistoryEntry;
  sessionId: string;
  backupAbsPath: string | null;
}

export function resolveOfficeHistoryRoot(
  outputDir: string = resolveOutputDir()
): string {
  return join(outputDir, OFFICE_HISTORY_DIR_NAME);
}

export function sanitizeHistorySegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 80);
  return cleaned || 'default';
}

export function historySessionDir(root: string, sessionId: string): string {
  return join(root, sanitizeHistorySegment(sessionId));
}

function manifestPath(root: string, sessionId: string): string {
  return join(
    historySessionDir(root, sessionId),
    OFFICE_HISTORY_MANIFEST_FILE
  );
}

function isValidEntry(value: unknown): value is OfficeHistoryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const e = value as Partial<OfficeHistoryEntry>;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    typeof e.timestamp === 'number' &&
    typeof e.targetPath === 'string' &&
    e.targetPath.length > 0 &&
    typeof e.afterSha256 === 'string'
  );
}

export function readHistoryManifest(
  root: string,
  sessionId: string
): OfficeHistoryManifest {
  const file = manifestPath(root, sessionId);
  if (!existsSync(file)) {
    return { version: OFFICE_HISTORY_MANIFEST_VERSION, entries: [] };
  }
  try {
    const parsed = JSON.parse(
      readFileSync(file, 'utf8')
    ) as Partial<OfficeHistoryManifest>;
    if (!parsed || !Array.isArray(parsed.entries)) {
      return { version: OFFICE_HISTORY_MANIFEST_VERSION, entries: [] };
    }
    return {
      version:
        typeof parsed.version === 'number'
          ? parsed.version
          : OFFICE_HISTORY_MANIFEST_VERSION,
      entries: parsed.entries.filter(isValidEntry),
    };
  } catch (err) {
    logger.warn('历史清单解析失败，按空清单处理（不影响既有备份文件）', {
      file,
      error: String(err),
    });
    return { version: OFFICE_HISTORY_MANIFEST_VERSION, entries: [] };
  }
}

export function writeHistoryManifest(
  root: string,
  sessionId: string,
  manifest: OfficeHistoryManifest
): void {
  const dir = historySessionDir(root, sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, OFFICE_HISTORY_MANIFEST_FILE);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** 分配唯一的备份文件名（`<timestamp>-<filename>`）与实际路径（不创建文件） */
export function allocateHistoryBackup(
  root: string,
  sessionId: string,
  targetPath: string,
  timestamp: number
): { backupFile: string; absPath: string; timestamp: number } {
  const dir = historySessionDir(root, sessionId);
  mkdirSync(dir, { recursive: true });
  const ext = extname(targetPath);
  const base =
    basename(targetPath, ext)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 80) || 'doc';
  let stamp = timestamp;
  let candidate = `${stamp}-${base}${ext}`;
  while (existsSync(join(dir, candidate))) {
    stamp += 1;
    candidate = `${stamp}-${base}${ext}`;
  }
  return {
    backupFile: candidate,
    absPath: join(dir, candidate),
    timestamp: stamp,
  };
}

/** 按上限（条数/字节）裁剪清单，并删除被裁条目的备份文件（至少保留最新一条） */
export function pruneHistoryManifest(
  root: string,
  sessionId: string,
  manifest: OfficeHistoryManifest
): { manifest: OfficeHistoryManifest; removed: OfficeHistoryEntry[] } {
  const dir = historySessionDir(root, sessionId);
  const entries = [...manifest.entries].sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id)
  );
  const sizes = new Map<string, number>();
  let totalBytes = 0;
  for (const entry of entries) {
    let size = 0;
    if (entry.backupFile) {
      try {
        size = statSync(join(dir, entry.backupFile)).size;
      } catch {
        // @ignore-catch — 备份文件缺失/stat 失败时按记录字节数兜底，清单继续保留
        size = entry.beforeBytes ?? 0;
      }
    }
    sizes.set(entry.id, size);
    totalBytes += size;
  }
  const removed: OfficeHistoryEntry[] = [];
  while (
    entries.length > 1 &&
    (entries.length > OFFICE_HISTORY_MAX_ENTRIES_PER_SESSION ||
      totalBytes > OFFICE_HISTORY_MAX_BYTES_PER_SESSION)
  ) {
    const oldest = entries.shift();
    if (!oldest) break;
    totalBytes -= sizes.get(oldest.id) ?? 0;
    if (oldest.backupFile) {
      try {
        rmSync(join(dir, oldest.backupFile), { force: true });
      } catch (err) {
        logger.warn('清理历史备份失败（忽略，清单已移除）', {
          backupFile: oldest.backupFile,
          error: String(err),
        });
      }
    }
    removed.push(oldest);
  }
  return {
    manifest: { version: manifest.version, entries },
    removed,
  };
}

/** 追加一条历史并裁剪；返回被清理的条目（便于调用方记录日志） */
export function appendHistoryEntry(
  root: string,
  sessionId: string,
  entry: OfficeHistoryEntry
): OfficeHistoryEntry[] {
  const current = readHistoryManifest(root, sessionId);
  current.entries.push(entry);
  const pruned = pruneHistoryManifest(root, sessionId, current);
  writeHistoryManifest(root, sessionId, pruned.manifest);
  return pruned.removed;
}

/**
 * 删除某目标文件在 `minTimestamp`（含）之后的所有历史条目及其备份。
 * 用于按历史版本回滚：回滚到较早版本后，其后（更新）的条目不再可撤销，
 * 避免下一次 undo 反而"前进"到被回滚掉的新版本。
 */
export function removeHistoryEntriesForTarget(
  root: string,
  targetPath: string,
  minTimestamp: number
): string[] {
  if (!existsSync(root)) return [];
  const key = pathKey(targetPath);
  const removedIds: string[] = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const sessionId = dirent.name;
    const manifest = readHistoryManifest(root, sessionId);
    const keep: OfficeHistoryEntry[] = [];
    let changed = false;
    for (const entry of manifest.entries) {
      const matches =
        pathKey(entry.targetPath) === key && entry.timestamp >= minTimestamp;
      if (!matches) {
        keep.push(entry);
        continue;
      }
      changed = true;
      removedIds.push(entry.id);
      if (entry.backupFile) {
        try {
          rmSync(join(historySessionDir(root, sessionId), entry.backupFile), {
            force: true,
          });
        } catch (err) {
          logger.warn('删除历史备份失败（忽略）', {
            backupFile: entry.backupFile,
            error: String(err),
          });
        }
      }
    }
    if (changed) {
      writeHistoryManifest(root, sessionId, {
        version: manifest.version,
        entries: keep,
      });
    }
  }
  return removedIds;
}

function pathKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 列出目标文件的全部历史条目（按时间戳倒序，index 即 `undo` 的 version）。
 * 跨会话目录扫描；含新建文件（backupFile=null）条目，以保持 version 索引一致。
 */
export function listHistoryEntriesForTarget(
  root: string,
  targetPath: string
): LocatedHistoryEntry[] {
  if (!existsSync(root)) return [];
  const key = pathKey(targetPath);
  const matched: LocatedHistoryEntry[] = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const sessionId = dirent.name;
    const manifest = readHistoryManifest(root, sessionId);
    for (const entry of manifest.entries) {
      if (pathKey(entry.targetPath) !== key) continue;
      matched.push({
        entry,
        sessionId,
        backupAbsPath: entry.backupFile
          ? join(historySessionDir(root, sessionId), entry.backupFile)
          : null,
      });
    }
  }
  matched.sort(
    (a, b) =>
      b.entry.timestamp - a.entry.timestamp || b.entry.id.localeCompare(a.entry.id)
  );
  return matched;
}

/**
 * 按目标文件查找最新历史条目（`version` = 0 最近一次，1 倒数第二次…）。
 * 跨会话目录扫描，按时间戳倒序选择。
 */
export function findHistoryEntryForUndo(
  root: string,
  targetPath: string,
  version: number = 0
): LocatedHistoryEntry | null {
  if (!Number.isInteger(version) || version < 0) return null;
  return listHistoryEntriesForTarget(root, targetPath)[version] ?? null;
}
