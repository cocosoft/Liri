/**
 * 旧会话可恢复清理：默认只读盘点（dry-run）；显式 execute 才先备份并移除旧目录。
 *
 * 绝不触碰 session-kernel 事件目录与 canary 策略文件；无法确认安全的旧会话一律跳过。
 * 清理清单与 manifest 落盘到 backupDir，支持审计与人工回滚。
 */
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
  type SessionCanaryPolicy,
} from './SessionCanaryPolicy';
import {
  listLegacySessionSources,
  type LegacySessionSource,
} from './LegacySessionLayout';
import { JsonlSessionPersistence } from './JsonlSessionPersistence';
import { buildSessionMigrationPreflight } from './SessionMigrationPreflight';
import { syncDirectoryBestEffort } from './DurableDirectory';
import { SessionAlreadyOwnedError } from '../contracts/sessionPersistenceContract';

const logger = getLogger('session:kernel:legacyCleanup');

export type LegacyCleanupReason =
  | 'empty'
  | 'disabled-mismatch'
  | 'migrated-switched'
  | 'meta-missing';

export interface LegacyCleanupCandidate {
  sessionId: string;
  hashDir: string;
  legacyDir: string;
  kernelSessionExists: boolean;
  reason: LegacyCleanupReason;
  sizeBytes: number;
}

export interface LegacyCleanupPlan {
  total: number;
  candidates: LegacyCleanupCandidate[];
  skipped: Array<{ sessionId: string; reason: string }>;
}

export interface LegacyCleanupExecutionItem {
  sessionId: string;
  status: 'moved' | 'would-move' | 'skipped';
  targetDir?: string;
}

export interface LegacyCleanupExecutionResult {
  execute: boolean;
  moved: number;
  skipped: number;
  manifestPath?: string;
  items: LegacyCleanupExecutionItem[];
}

interface FileDigest {
  path: string;
  size: number;
  sha256: string;
}

interface ManifestEntry {
  sessionId: string;
  hashDir: string;
  reason: LegacyCleanupReason;
  originalPath: string;
  backupPath: string;
  sizeBytes: number;
  files: FileDigest[];
  status: 'prepared' | 'moved';
  preparedAt: string;
  movedAt?: string;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

async function kernelSessionHasEvents(
  kernelSessionsDir: string,
  sessionId: string
): Promise<boolean> {
  const dir = path.join(
    kernelSessionsDir,
    `s_${encodeURIComponent(sessionId)}`
  );
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.some(
      (entry) => entry.isFile() && entry.name.startsWith('events')
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

async function collectFilesWithHashes(
  dir: string,
  base = ''
): Promise<{ files: FileDigest[]; totalBytes: number }> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: FileDigest[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await collectFilesWithHashes(abs, rel);
      files.push(...nested.files);
      totalBytes += nested.totalBytes;
    } else if (entry.isFile()) {
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of createReadStream(abs)) {
        const buffer = chunk as Buffer;
        size += buffer.length;
        hash.update(buffer);
      }
      files.push({
        path: rel,
        size,
        sha256: hash.digest('hex'),
      });
      totalBytes += size;
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, totalBytes };
}

async function loadPolicySafe(
  policyFilePath: string | undefined
): Promise<SessionCanaryPolicy> {
  if (!policyFilePath) return { ...DEFAULT_SESSION_CANARY_POLICY };
  try {
    return await new SessionCanaryPolicyStore(policyFilePath).load();
  } catch (err) {
    logger.warn('legacyCleanup: 策略读取失败，按默认空名单保守处理', {
      policyFilePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...DEFAULT_SESSION_CANARY_POLICY };
  }
}

async function classifySource(
  source: LegacySessionSource,
  orderContext: {
    policy: SessionCanaryPolicy;
    preflight: Map<
      string,
      { action?: string; shadowOk?: boolean; shadowStatus?: string }
    >;
    kernelSessionsDir: string;
  }
): Promise<{
  candidate?: LegacyCleanupCandidate;
  skipped?: { sessionId: string; reason: string };
}> {
  const { policy, preflight, kernelSessionsDir } = orderContext;
  const kernelSessionExists = await kernelSessionHasEvents(
    kernelSessionsDir,
    source.sessionId
  );
  const legacyBytes =
    (await fileSizeOrZero(source.messagesFilePath)) +
    (await fileSizeOrZero(source.eventsFilePath));
  const hasSessionJson = await pathExists(
    path.join(source.sessionDir, 'session.json')
  );
  const item = preflight.get(source.sessionId);
  const shadowMismatch =
    item?.action === 'mismatch' ||
    (item?.shadowStatus === 'compared' && item?.shadowOk === false);
  const base = {
    sessionId: source.sessionId,
    hashDir: source.hashDir,
    legacyDir: source.sessionDir,
    kernelSessionExists,
    sizeBytes: legacyBytes,
  };

  // disableList 会话的事实源正是 legacy，绝不能移动其旧目录。
  if (policy.disableList.includes(source.sessionId)) {
    return {
      skipped: { sessionId: source.sessionId, reason: 'disabled-session' },
    };
  }
  if (kernelSessionExists && policy.switched.includes(source.sessionId)) {
    // 已 switched 会话的 legacy 投影可已冻结/失配；只保护仍被内核读取路径
    // 依赖的 session.json overlay 与可能存在的旧写者锁。
    if (hasSessionJson) {
      return {
        skipped: {
          sessionId: source.sessionId,
          reason: 'legacy-overlay-present',
        },
      };
    }
    const hasLegacyWriterLock =
      (await pathExists(path.join(source.sessionDir, '.writer.lock'))) ||
      (await pathExists(path.join(source.sessionDir, '.writer')));
    if (hasLegacyWriterLock) {
      return {
        skipped: {
          sessionId: source.sessionId,
          reason: 'legacy-writer-lock',
        },
      };
    }
    return { candidate: { ...base, reason: 'migrated-switched' } };
  }
  if (shadowMismatch) {
    return {
      skipped: { sessionId: source.sessionId, reason: 'shadow-mismatch' },
    };
  }
  if (!kernelSessionExists && legacyBytes === 0) {
    return {
      candidate: {
        ...base,
        reason:
          source.hasMessages || source.hasEvents || hasSessionJson
            ? 'empty'
            : 'meta-missing',
      },
    };
  }
  if (!kernelSessionExists) {
    return {
      skipped: {
        sessionId: source.sessionId,
        reason: 'unmigrated-session',
      },
    };
  }
  return {
    skipped: { sessionId: source.sessionId, reason: 'not-switched' },
  };
}

async function buildPlanAndSources(options: {
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
}): Promise<{
  plan: LegacyCleanupPlan;
  sourceById: Map<string, LegacySessionSource>;
}> {
  const policy = await loadPolicySafe(options.policyFilePath);
  const sources = await listLegacySessionSources(options.legacySessionsDir, {
    includeEmpty: true,
  });
  const port = new JsonlSessionPersistence(options.kernelSessionsDir);
  const preflight = await buildSessionMigrationPreflight({
    legacySessionsDir: options.legacySessionsDir,
    port,
    policy,
  });
  const preflightMap = new Map(
    preflight.items.map((item) => [item.sessionId, item])
  );
  const sourceById = new Map(
    sources.map((source) => [source.sessionId, source])
  );
  const candidates: LegacyCleanupCandidate[] = [];
  const skipped: Array<{ sessionId: string; reason: string }> = [];
  for (const source of sources) {
    const classified = await classifySource(source, {
      policy,
      preflight: preflightMap,
      kernelSessionsDir: options.kernelSessionsDir,
    });
    if (classified.candidate) candidates.push(classified.candidate);
    else if (classified.skipped) skipped.push(classified.skipped);
  }
  return {
    plan: { total: sources.length, candidates, skipped },
    sourceById,
  };
}

export async function planLegacyCleanup(options: {
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
}): Promise<LegacyCleanupPlan> {
  return (await buildPlanAndSources(options)).plan;
}

function backupTargetFor(
  backupDir: string,
  candidate: LegacyCleanupCandidate
): string {
  return candidate.hashDir
    ? path.join(backupDir, candidate.hashDir, candidate.sessionId)
    : path.join(backupDir, candidate.sessionId);
}

async function allocateManifestPath(backupDir: string): Promise<string> {
  const base = path.join(backupDir, `cleanup-manifest-${Date.now()}.json`);
  let manifestPath = base;
  let suffix = 0;
  while (await pathExists(manifestPath)) {
    suffix += 1;
    manifestPath = path.join(
      backupDir,
      `cleanup-manifest-${Date.now()}-${suffix}.json`
    );
  }
  return manifestPath;
}

async function writeManifestContent(
  manifestPath: string,
  backupDir: string,
  payload: unknown
): Promise<void> {
  const tmp = `${manifestPath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    await fs.mkdir(backupDir, { recursive: true });
    handle = await fs.open(tmp, 'w');
    await handle.writeFile(JSON.stringify(payload, null, 2), 'utf-8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, manifestPath);
    await syncDirectoryBestEffort(backupDir, {
      label: 'legacyCleanupManifest',
      logDebug: (message, meta) => logger.debug(message, meta),
    });
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖 manifest 写入错误
        logger.debug('legacyCleanup: 关闭 manifest 临时句柄失败', {
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fs.rm(tmp, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖 manifest 写入错误
      logger.debug('legacyCleanup: 清理 manifest 临时文件失败', {
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

async function syncCopiedTree(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await syncCopiedTree(abs);
    } else if (entry.isFile()) {
      const handle = await fs.open(abs, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  await syncDirectoryBestEffort(dir, {
    label: 'legacyCleanupBackup',
    logDebug: (message, meta) => logger.debug(message, meta),
  });
}

export async function executeLegacyCleanup(options: {
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
  backupDir: string;
  execute?: boolean;
}): Promise<LegacyCleanupExecutionResult> {
  const execute = options.execute === true;
  const { plan, sourceById } = await buildPlanAndSources(options);
  const items: LegacyCleanupExecutionItem[] = [];
  let moved = 0;
  let skipped = plan.skipped.length;
  const manifestEntries: ManifestEntry[] = [];
  const manifestBase = {
    version: 1,
    createdAt: new Date().toISOString(),
    environment: {
      user: configManager.env('USERNAME') ?? configManager.env('USER') ?? '',
      platform: process.platform,
      cwd: process.cwd(),
    },
  };
  let manifestPath: string | undefined;
  const persistManifest = async (): Promise<void> => {
    if (!manifestPath)
      manifestPath = await allocateManifestPath(options.backupDir);
    await writeManifestContent(manifestPath, options.backupDir, {
      ...manifestBase,
      entries: manifestEntries,
    });
  };

  for (const candidate of plan.candidates) {
    const targetDir = backupTargetFor(options.backupDir, candidate);
    if (await pathExists(targetDir)) {
      items.push({
        sessionId: candidate.sessionId,
        status: 'skipped',
        targetDir,
      });
      skipped += 1;
      continue;
    }
    if (!execute) {
      items.push({
        sessionId: candidate.sessionId,
        status: 'would-move',
        targetDir,
      });
      continue;
    }
    const source = sourceById.get(candidate.sessionId);
    if (!source) {
      items.push({ sessionId: candidate.sessionId, status: 'skipped' });
      skipped += 1;
      continue;
    }
    const tmpDir = `${targetDir}.tmp.${randomUUID()}`;
    let entry: ManifestEntry | null = null;
    const moveOne = async (): Promise<void> => {
      try {
        const digest = await collectFilesWithHashes(source.sessionDir);
        entry = {
          sessionId: candidate.sessionId,
          hashDir: candidate.hashDir,
          reason: candidate.reason,
          originalPath: source.sessionDir,
          backupPath: targetDir,
          sizeBytes: digest.totalBytes,
          files: digest.files,
          status: 'prepared',
          preparedAt: new Date().toISOString(),
        };
        manifestEntries.push(entry);
        // 先持久化 intent manifest（含原路径/备份路径/哈希），再复制与删除。
        await persistManifest();
        await fs.mkdir(path.dirname(targetDir), { recursive: true });
        await fs.cp(source.sessionDir, tmpDir, {
          recursive: true,
          force: false,
          errorOnExist: true,
        });
        await syncCopiedTree(tmpDir);
        await fs.rename(tmpDir, targetDir);
        await syncDirectoryBestEffort(path.dirname(targetDir), {
          label: 'legacyCleanupBackupTarget',
          logDebug: (message, meta) => logger.debug(message, meta),
        });
        await fs.rm(source.sessionDir, { recursive: true, force: true });
        await syncDirectoryBestEffort(path.dirname(source.sessionDir), {
          label: 'legacyCleanupSourceParent',
          logDebug: (message, meta) => logger.debug(message, meta),
        });
        entry.status = 'moved';
        entry.movedAt = new Date().toISOString();
        await persistManifest();
        moved += 1;
        items.push({
          sessionId: candidate.sessionId,
          status: 'moved',
          targetDir,
        });
      } catch (err) {
        logger.warn(
          'legacyCleanup: 移动旧会话失败，保留原目录与 intent manifest',
          {
            sessionId: candidate.sessionId,
            sourceDir: source.sessionDir,
            targetDir,
            error: err instanceof Error ? err.message : String(err),
          }
        );
        try {
          await fs.rm(tmpDir, { recursive: true, force: true });
        } catch (cleanupErr) {
          // @ignore-catch — 临时目录清理失败不掩盖主错误
          logger.debug('legacyCleanup: 清理临时备份目录失败', {
            tmpDir,
            error:
              cleanupErr instanceof Error
                ? cleanupErr.message
                : String(cleanupErr),
          });
        }
        items.push({
          sessionId: candidate.sessionId,
          status: 'skipped',
          targetDir,
        });
        skipped += 1;
      }
    };

    try {
      if (candidate.kernelSessionExists) {
        const port = new JsonlSessionPersistence(options.kernelSessionsDir);
        await port.withSessionWriteLease(candidate.sessionId, moveOne);
      } else {
        await moveOne();
      }
    } catch (err) {
      if (err instanceof SessionAlreadyOwnedError) {
        logger.info('legacyCleanup:skip', {
          sessionId: candidate.sessionId,
          reason: 'active-writer-lease',
        });
      } else {
        logger.warn('legacyCleanup: 获取会话写租约失败，保留原目录', {
          sessionId: candidate.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      items.push({
        sessionId: candidate.sessionId,
        status: 'skipped',
        targetDir,
      });
      skipped += 1;
    }
  }

  return {
    execute,
    moved,
    skipped,
    ...(manifestPath ? { manifestPath } : {}),
    items,
  };
}
