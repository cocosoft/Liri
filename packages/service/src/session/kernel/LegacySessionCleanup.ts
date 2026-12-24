/**
 * 旧会话可恢复清理：默认只读盘点（dry-run）；显式 execute 才先备份并移除旧目录。
 *
 * 绝不触碰 session-kernel 事件目录与 canary 策略文件；无法确认安全的旧会话一律跳过。
 * 清理清单与 manifest 落盘到 backupDir，支持审计与人工回滚。
 */
import fs from "fs/promises";
import path from "path";
import { createHash, randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import {
  DEFAULT_SESSION_CANARY_POLICY,
  SessionCanaryPolicyStore,
  type SessionCanaryPolicy,
} from "./SessionCanaryPolicy";
import {
  listLegacySessionSources,
  type LegacySessionSource,
} from "./LegacySessionLayout";
import { JsonlSessionPersistence } from "./JsonlSessionPersistence";
import { buildSessionMigrationPreflight } from "./SessionMigrationPreflight";
import { syncDirectoryBestEffort } from "./DurableDirectory";

const logger = getLogger("session:kernel:legacyCleanup");

export type LegacyCleanupReason =
  | "empty"
  | "disabled-mismatch"
  | "migrated-switched"
  | "meta-missing";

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
  status: "moved" | "would-move" | "skipped";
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
  movedAt: string;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function fileSizeOrZero(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
}

async function kernelSessionHasEvents(
  kernelSessionsDir: string,
  sessionId: string,
): Promise<boolean> {
  const dir = path.join(kernelSessionsDir, `s_${encodeURIComponent(sessionId)}`);
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.some(
      (entry) => entry.isFile() && entry.name.startsWith("events"),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function collectFilesWithHashes(
  dir: string,
  base = "",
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
      const data = await fs.readFile(abs);
      files.push({
        path: rel,
        size: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      });
      totalBytes += data.length;
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, totalBytes };
}

async function loadPolicySafe(
  policyFilePath: string | undefined,
): Promise<SessionCanaryPolicy> {
  if (!policyFilePath) return { ...DEFAULT_SESSION_CANARY_POLICY };
  try {
    return await new SessionCanaryPolicyStore(policyFilePath).load();
  } catch (err) {
    logger.warn("legacyCleanup: 策略读取失败，按默认空名单保守处理", {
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
  },
): Promise<{
  candidate?: LegacyCleanupCandidate;
  skipped?: { sessionId: string; reason: string };
}> {
  const { policy, preflight, kernelSessionsDir } = orderContext;
  const kernelSessionExists = await kernelSessionHasEvents(
    kernelSessionsDir,
    source.sessionId,
  );
  const legacyBytes =
    (await fileSizeOrZero(source.messagesFilePath)) +
    (await fileSizeOrZero(source.eventsFilePath));
  const hasSessionJson = await pathExists(
    path.join(source.sessionDir, "session.json"),
  );
  const item = preflight.get(source.sessionId);
  const shadowMismatch =
    item?.action === "mismatch" ||
    (item?.shadowStatus === "compared" && item?.shadowOk === false);
  const base = {
    sessionId: source.sessionId,
    hashDir: source.hashDir,
    legacyDir: source.sessionDir,
    kernelSessionExists,
    sizeBytes: legacyBytes,
  };

  if (kernelSessionExists && policy.switched.includes(source.sessionId)) {
    return { candidate: { ...base, reason: "migrated-switched" } };
  }
  if (
    kernelSessionExists &&
    policy.disableList.includes(source.sessionId) &&
    shadowMismatch
  ) {
    return { candidate: { ...base, reason: "disabled-mismatch" } };
  }
  if (!kernelSessionExists && legacyBytes === 0) {
    return {
      candidate: {
        ...base,
        reason:
          source.hasMessages || source.hasEvents || hasSessionJson
            ? "empty"
            : "meta-missing",
      },
    };
  }
  if (!kernelSessionExists) {
    return {
      skipped: {
        sessionId: source.sessionId,
        reason: "unmigrated-session",
      },
    };
  }
  if (shadowMismatch) {
    return {
      skipped: { sessionId: source.sessionId, reason: "shadow-mismatch" },
    };
  }
  if (!policy.switched.includes(source.sessionId)) {
    return {
      skipped: { sessionId: source.sessionId, reason: "not-switched" },
    };
  }
  return {
    skipped: { sessionId: source.sessionId, reason: "unclassified" },
  };
}

async function buildPlanAndSources(
  options: {
    legacySessionsDir: string;
    kernelSessionsDir: string;
    policyFilePath?: string;
  },
): Promise<{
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
  const preflightMap = new Map(preflight.items.map((item) => [item.sessionId, item]));
  const sourceById = new Map(sources.map((source) => [source.sessionId, source]));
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
  candidate: LegacyCleanupCandidate,
): string {
  return candidate.hashDir
    ? path.join(backupDir, candidate.hashDir, candidate.sessionId)
    : path.join(backupDir, candidate.sessionId);
}

async function writeManifestAtomic(
  backupDir: string,
  payload: unknown,
): Promise<string> {
  const base = path.join(backupDir, `cleanup-manifest-${Date.now()}.json`);
  let manifestPath = base;
  let suffix = 0;
  while (await pathExists(manifestPath)) {
    suffix += 1;
    manifestPath = path.join(
      backupDir,
      `cleanup-manifest-${Date.now()}-${suffix}.json`,
    );
  }
  const tmp = `${manifestPath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    await fs.mkdir(backupDir, { recursive: true });
    handle = await fs.open(tmp, "w");
    await handle.writeFile(JSON.stringify(payload, null, 2), "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, manifestPath);
    await syncDirectoryBestEffort(backupDir, {
      label: "legacyCleanupManifest",
      logDebug: (message, meta) => logger.debug(message, meta),
    });
    return manifestPath;
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖 manifest 写入错误
        logger.debug("legacyCleanup: 关闭 manifest 临时句柄失败", {
          error: closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fs.rm(tmp, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖 manifest 写入错误
      logger.debug("legacyCleanup: 清理 manifest 临时文件失败", {
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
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

  for (const candidate of plan.candidates) {
    const targetDir = backupTargetFor(options.backupDir, candidate);
    if (await pathExists(targetDir)) {
      items.push({ sessionId: candidate.sessionId, status: "skipped", targetDir });
      skipped += 1;
      continue;
    }
    if (!execute) {
      items.push({
        sessionId: candidate.sessionId,
        status: "would-move",
        targetDir,
      });
      continue;
    }
    const source = sourceById.get(candidate.sessionId);
    if (!source) {
      items.push({ sessionId: candidate.sessionId, status: "skipped" });
      skipped += 1;
      continue;
    }
    const tmpDir = `${targetDir}.tmp.${randomUUID()}`;
    try {
      const digest = await collectFilesWithHashes(source.sessionDir);
      await fs.mkdir(path.dirname(targetDir), { recursive: true });
      await fs.cp(source.sessionDir, tmpDir, {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      await fs.rename(tmpDir, targetDir);
      await fs.rm(source.sessionDir, { recursive: true, force: true });
      moved += 1;
      manifestEntries.push({
        sessionId: candidate.sessionId,
        hashDir: candidate.hashDir,
        reason: candidate.reason,
        originalPath: source.sessionDir,
        backupPath: targetDir,
        sizeBytes: digest.totalBytes,
        files: digest.files,
        movedAt: new Date().toISOString(),
      });
      items.push({
        sessionId: candidate.sessionId,
        status: "moved",
        targetDir,
      });
    } catch (err) {
      logger.warn("legacyCleanup: 移动旧会话失败，已保留原目录", {
        sessionId: candidate.sessionId,
        sourceDir: source.sessionDir,
        targetDir,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        await fs.rm(tmpDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        // @ignore-catch — 临时目录清理失败不掩盖主错误
        logger.debug("legacyCleanup: 清理临时备份目录失败", {
          tmpDir,
          error:
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr),
        });
      }
      items.push({
        sessionId: candidate.sessionId,
        status: "skipped",
        targetDir,
      });
      skipped += 1;
    }
  }

  let manifestPath: string | undefined;
  if (execute && manifestEntries.length > 0) {
    manifestPath = await writeManifestAtomic(options.backupDir, {
      version: 1,
      createdAt: new Date().toISOString(),
      environment: {
        user: process.env.USERNAME ?? process.env.USER ?? "",
        platform: process.platform,
        cwd: process.cwd(),
      },
      entries: manifestEntries,
    });
  }
  return {
    execute,
    moved,
    skipped,
    ...(manifestPath ? { manifestPath } : {}),
    items,
  };
}
