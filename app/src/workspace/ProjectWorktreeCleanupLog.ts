/**
 * Issue #943：工作树清理结果审计（运行期数据目录，不污染仓库）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('workspace:ProjectWorktreeCleanupLog');
const MAX_CLEANUP_RECORDS = 20;

export type ProjectWorktreeCleanupStatus = 'removed' | 'retained' | 'failed';

export interface ProjectWorktreeCleanupRecord {
  worktreePath: string;
  status: ProjectWorktreeCleanupStatus;
  reason?: string;
  snapshot?: string;
  recordedAt: number;
}

export function resolveWorktreeCleanupLogPath(repoPath: string): string {
  const normalized = resolve(repoPath);
  const key =
    process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const hash = createHash('sha1').update(key).digest('hex');
  return join(resolveDataDir(), 'worktree-cleanup-logs', `${hash}.json`);
}

function isValidStatus(value: unknown): value is ProjectWorktreeCleanupStatus {
  return value === 'removed' || value === 'retained' || value === 'failed';
}

function parseRecord(raw: unknown): ProjectWorktreeCleanupRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.worktreePath !== 'string') return null;
  if (!isValidStatus(value.status)) return null;
  return {
    worktreePath: value.worktreePath,
    status: value.status,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.snapshot === 'string' ? { snapshot: value.snapshot } : {}),
    recordedAt:
      typeof value.recordedAt === 'number' ? value.recordedAt : Date.now(),
  };
}

function readRecordMap(
  repoPath: string
): Map<string, ProjectWorktreeCleanupRecord> {
  const path = resolveWorktreeCleanupLogPath(repoPath);
  const map = new Map<string, ProjectWorktreeCleanupRecord>();
  if (!existsSync(path)) return map;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return map;
    }
    const byWorktree = (parsed as { byWorktree?: unknown }).byWorktree;
    if (
      !byWorktree ||
      typeof byWorktree !== 'object' ||
      Array.isArray(byWorktree)
    ) {
      return map;
    }
    for (const [key, value] of Object.entries(byWorktree)) {
      const record = parseRecord(value);
      if (record) map.set(record.worktreePath || key, record);
    }
    return map;
  } catch {
    // @ignore-catch — 损坏日志文件按无记录处理
    return map;
  }
}

export function recordWorktreeCleanup(
  repoPath: string,
  record: ProjectWorktreeCleanupRecord
): void {
  try {
    const map = readRecordMap(repoPath);
    map.set(record.worktreePath, record);
    if (map.size > MAX_CLEANUP_RECORDS) {
      const kept = [...map.entries()]
        .sort((a, b) => b[1].recordedAt - a[1].recordedAt)
        .slice(0, MAX_CLEANUP_RECORDS);
      map.clear();
      for (const [key, value] of kept) map.set(key, value);
    }
    const path = resolveWorktreeCleanupLogPath(repoPath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        { version: 1, byWorktree: Object.fromEntries(map) },
        null,
        2
      ),
      'utf-8'
    );
  } catch (error) {
    // @ignore-catch — 审计日志写入失败不阻断清理流程
    logger.warn('写入工作树清理审计记录失败', {
      repoPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function listWorktreeCleanups(
  repoPath: string,
  limit = 10
): ProjectWorktreeCleanupRecord[] {
  const safeLimit = Math.max(1, Math.min(limit, MAX_CLEANUP_RECORDS));
  return [...readRecordMap(repoPath).values()]
    .sort((a, b) => b.recordedAt - a.recordedAt)
    .slice(0, safeLimit);
}
