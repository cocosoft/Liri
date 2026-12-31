/**
 * 制品保留策略（D3，2026-09-22）
 *
 * **背景**：`~/.pyapp/data` 实测 **15.1GB**，其中多类"会话派生制品"原先**完全没有保留策略**：
 *  - `traces/`      6795MB（36 天，单日最高 662MB；写入方无任何清理代码）
 *  - `snapshots/`   4430MB（495 个 rollback 轮次目录，单个 manifest ~17MB；只在显式 undo 时删单轮）
 *  - `checkpoints/` 1181MB（5140 文件；仅"每会话 50"上限 ⇒ 总量 = 会话数 × 50，不受控）
 *  - `logs/`        498MB（38 个轮转件；`rotateLogs()` **只轮转不删除**，`LogConfig` 的
 *                   `maxFiles=5`/`maxSize=10MB` 在 logging 栈内**无消费者**）
 *  - `otel-traces/` 37MB（按日 jsonl，与 traces 同构）
 *  - `transcripts/` 27MB · `tool-results/` 26MB（按次追加）
 *
 * **2026-09-22 追加**：`artifacts/eventloop-blocks/<stamp>/`（事件循环阻塞探针产物：
 * `profile.cpuprofile` + `summary.md`）—— 单份数 MB 且产生速率与阻塞频率绑定
 * （实测阻塞 562 次 / 11 天），按"龄 7 天 + 上限 30 份"清理（目录型判据）。
 *
 * **明确不纳入**：`background/tasks.jsonl`（单文件追加）—— 按龄删"单文件"等于**一次删掉全部历史**，
 * 需的是"按大小轮转/截断"而非年龄清理，属另一机制，另议。
 *
 * **职责边界（归一化）**：会话本体与"被剪枝会话的检查点"由既有
 * [`SessionPruner`](./SessionPruner.ts)（30 天 / 1000 会话 / 联动清检查点）负责；
 * `backups/`（DB 备份，`maxBackups=7`）本就有效；本模块只补**制品级**缺口，不重复实现。
 *
 * **安全约束**（destructive 代码必须自我约束）：
 *  ① 只触碰**白名单目录**（traces / checkpoints / snapshots / otel-traces / logs / transcripts
 *     / tool-results / `artifacts/eventloop-blocks`），且只按**文件名前缀/后缀**与
 *     **目录形状**（`session_<id>` 下的轮次目录、探针的 `<stamp>_lag<n>` 目录）匹配；
 *  ② 一律按 `mtime` 判龄，**最近的文件永不动**（快照还额外保底保留最新 1 轮；
 *     `logs` 只匹配 `app.log.<时间戳>` 轮转件，**活跃的 `app.log` 与异构 `*.log` 永不匹配**）；
 *  ③ 单条目失败只 warn 并继续（不中断整轮，也不因单点异常误删其它）；
 *  ④ 目录不可注入时（未传 `dirs`）才用生产路径，测试一律传临时目录。
 */

import { lstat, readFile, readdir, stat, rm, rmdir } from 'fs/promises';
import { join } from 'path';
import { getLogger, LOG_RETENTION_POLICY } from '@openliri/infra/monitoring';
import { MS_PER_DAY, MS_PER_MINUTE } from '@openliri/infra/constants';
import { INBOX_RETENTION_DAYS } from '@openliri/infra/constants/common';
import {
  resolveDataDir,
  resolveDataSubDir,
  resolveKnowledgeRawDir,
  resolveSnapshotsDir,
} from '@openliri/infra/environment';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import { pruneOrphanFtsShards } from './maintenance/FTSIndexMaintenance';
import { cleanupQuarantinedEventArtifactsInSessionsRoot } from './storage/oversizedEventLineQuarantine';

const logger = getLogger('session:artifact-retention');

/**
 * 保留策略。
 *
 * 取值依据（真机实测增速约 300–400MB/天）：
 *  - `traces` 7 天 —— 排查/复现窗口足够，且单日最大 662MB ⇒ 上限约 4.6GB → 收敛到 ~1.3GB；
 *  - `checkpoints` 14 天 —— 回滚是"近期操作"语义，长龄检查点几乎不会被用；
 *  - `snapshots` 30 天 + 每会话 20 轮 —— 与 `SessionPruner` 的会话 30 天口径对齐。
 */
export interface ArtifactRetentionPolicy {
  /** traces/*.jsonl 保留天数 */
  traceKeepDays: number;
  /** 2026-12-26（Phase 20）：traces 总字节预算（保留最新证据，超出删最旧） */
  traceMaxTotalBytes: number;
  /** checkpoints/checkpoint-*.json 保留天数 */
  checkpointKeepDays: number;
  /** snapshots 下各会话轮次目录的保留天数 */
  snapshotKeepDays: number;
  /** 每个会话额外保底保留的最近轮次数（不论年龄） */
  snapshotKeepRoundsPerSession: number;
  /** otel-traces/<date>.jsonl 保留天数（与 traces 同构的按日遥测） */
  otelTraceKeepDays: number;
  /** logs/app.log.<时间戳> 轮转件保留天数（**活跃的 app.log 本体永不删**） */
  logKeepDays: number;
  /** transcripts/*.jsonl 保留天数 */
  transcriptKeepDays: number;
  /** tool-results/*.txt 保留天数 */
  toolResultKeepDays: number;
  /** 2026-12-26：run-logs/*.jsonl 按日运行日志保留天数 */
  runLogKeepDays: number;
  /** 2026-12-26：migrations/<dir> 旧迁移回滚备份目录保留天数 */
  migrationBackupKeepDays: number;
  /** 2026-12-26（Phase 13）：知识库遗留 raw/inbound/auto_ingest 保留天数 */
  legacyAutoIngestKeepDays: number;
  /** 2026-12-26（Phase 23）：backups 根目录手动迁移快照保留天数 */
  manualBackupKeepDays: number;
  /** 2026-12-26（Phase 33）：data/plans 终态计划文件保留天数（保留 pending/running） */
  planKeepDays: number;
  /**
   * `artifacts/eventloop-blocks/<stamp>/` 保留天数（2026-09-22 新增）。
   *
   * 来源：事件循环阻塞探针（`diagnostics/loopProbe`）的归因产物 —— 每次阻塞转储
   * `profile.cpuprofile` + `summary.md`，单份可达数 MB 且**天然连续产生**（阻塞高频重复），
   * 必须有上限，否则又是"只增不减"的制品。
   */
  eventLoopBlockKeepDays: number;
  /** `artifacts/eventloop-blocks` 下最多保留份数（不论年龄，最新优先） */
  eventLoopBlockMaxCount: number;
  /**
   * A3（2026-11-05）：`inbox_items` **终态行**（`replied/expired/dismissed`）保留天数。
   *
   * 过期只改状态不删行（实测 991 条里 934 条终态永久占库）⇒ 与 transcripts 同口径 30 天。
   */
  inboxKeepDays: number;
}

export const DEFAULT_ARTIFACT_RETENTION: ArtifactRetentionPolicy = {
  traceKeepDays: 7,
  traceMaxTotalBytes: 1024 * 1024 * 1024,
  checkpointKeepDays: 14,
  snapshotKeepDays: 30,
  snapshotKeepRoundsPerSession: 20,
  // 与 traces 同口径：都是"按日追加的排查类遥测"，7 天够复现窗口
  otelTraceKeepDays: 7,
  // 轮转日志比遥测更可能被翻查（且单文件可达 71MB）⇒ 给 14 天（唯一事实源见 LOG_RETENTION_POLICY）
  logKeepDays: LOG_RETENTION_POLICY.retentionDays,
  transcriptKeepDays: 30,
  toolResultKeepDays: 30,
  runLogKeepDays: 30,
  // 2026-12-26：旧迁移回滚备份 30 天保留（过期清理，近期 db-before-* 保留）
  migrationBackupKeepDays: 30,
  // 2026-12-26（Phase 13）：历史遗留 auto_ingest 目录 30 天保留（仅清理该目录，不碰顶层 raw）
  legacyAutoIngestKeepDays: 30,
  // 2026-12-26（Phase 23）：backups 根目录手动迁移快照 30 天保留（排除受管 app 目录）
  manualBackupKeepDays: 30,
  // 2026-12-26（Phase 33）：终态计划 30 天保留（与 snapshots/transcripts 口径一致）
  planKeepDays: 30,
  // 探针产物：与 traces 同口径 7 天；单进程最多转储 3 份 ⇒ 30 份足够覆盖多轮取证会话
  eventLoopBlockKeepDays: 7,
  eventLoopBlockMaxCount: 30,
  // A3：与 transcripts / snapshots 的 30 天口径一致
  inboxKeepDays: INBOX_RETENTION_DAYS,
};

export interface RetentionStats {
  deleted: number;
  bytesFreed: number;
}

export interface ArtifactRetentionReport {
  traces: RetentionStats;
  checkpoints: RetentionStats;
  snapshots: RetentionStats;
  otelTraces: RetentionStats;
  logs: RetentionStats;
  transcripts: RetentionStats;
  toolResults: RetentionStats;
  runLogs: RetentionStats;
  /** 2026-12-26：FTS 派生索引孤儿分片清理统计 */
  ftsIndex: RetentionStats;
  /** 2026-12-26：旧迁移备份目录清理统计 */
  migrations: RetentionStats;
  /** 2026-12-26（Phase 13）：知识库遗留 inbound/auto_ingest 清理统计 */
  knowledgeLegacyAutoIngest: RetentionStats;
  /** 2026-12-26（Phase 23）：backups 根目录手动迁移快照清理统计 */
  manualBackups: RetentionStats;
  /** #2789：会话超大行隔离产物（过期备份/外置行/残留 tmp）周期清理统计 */
  quarantineArtifacts: RetentionStats;
  /** 2026-12-26（Phase 33）：终态计划文件清理统计 */
  plans: RetentionStats;
  eventLoopBlocks: RetentionStats;
  /** A3：`inbox_items` 终态行回收（`bytesFreed` 恒 0 —— 数据库文件不随行删除收缩） */
  inbox: RetentionStats;
  elapsedMs: number;
}

/** 目录注入点（测试用；缺省取生产路径） */
export interface ArtifactRetentionDirs {
  traces?: string;
  checkpoints?: string;
  snapshots?: string;
  otelTraces?: string;
  logs?: string;
  transcripts?: string;
  toolResults?: string;
  runLogs?: string;
  /** 2026-12-26：FTS 清理所需目录（三者同时注入才执行，避免测试误扫生产） */
  ftsIndex?: string;
  sessions?: string;
  sessionKernel?: string;
  migrations?: string;
  /** 2026-12-26（Phase 13）：知识库 raw 根目录（用于 legacy inbound/auto_ingest 清理） */
  knowledgeRaw?: string;
  /** 2026-12-26（Phase 23）：backups 根目录（用于手动快照保留，排除 app） */
  backups?: string;
  /** 2026-12-26（Phase 33）：plans 根目录（终态计划按龄保留） */
  plans?: string;
  eventLoopBlocks?: string;
}

export interface RunArtifactRetentionParams {
  policy?: Partial<ArtifactRetentionPolicy>;
  dirs?: ArtifactRetentionDirs;
  /** 时间注入（测试用；缺省 `Date.now()`） */
  now?: number;
  /**
   * A3（2026-11-05）：`inbox_items` 终态行回收（入参 cutoff，返回删除行数）。
   *
   * **刻意不设缺省实现**：本函数此前是纯文件清理，而 `resolveDbPath()` 指向**真实库** ——
   * 若默认落到生产库，任何注入隔离目录的用例都会误删真实审批记录。
   * 生产路径由调度器 `ensureArtifactRetentionScheduler` 显式注入（见 `purgeInboxRows`）。
   */
  purgeInbox?: (cutoffMs: number) => Promise<number>;
}

function emptyStats(): RetentionStats {
  return { deleted: 0, bytesFreed: 0 };
}

/** 路径不存在（首次启动尚无该目录）⇒ 空列表，不报错 */
async function safeReaddir(
  dir: string
): Promise<
  Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>
> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    // @ignore-catch — 目录不存在 = 无制品可清，属正常路径
    return [];
  }
}

/** 并发清理/轮转导致的目标已不存在（ENOENT）⇒ 视为已清理，不作为失败告警 */
export function isArtifactRetentionEnoent(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'ENOENT'
  );
}

/** 取条目大小（目录递归汇总；失败返回 0，仅用于统计） */
async function sizeOf(target: string): Promise<number> {
  try {
    const st = await stat(target);
    if (!st.isDirectory()) return st.size;
    let total = 0;
    const entries = await readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      total += await sizeOf(join(target, entry.name));
    }
    return total;
  } catch {
    // @ignore-catch — 统计口径，失败按 0 计
    return 0;
  }
}

/**
 * 按"名字过滤 + 年龄"清理单层目录里的文件。
 * 只处理**常规文件**（跳过目录/符号链接），失败逐条 warn 后继续。
 */
async function pruneFilesByAge(params: {
  dir: string;
  cutoffMs: number;
  match: (name: string) => boolean;
  /** 2026-12-26（Phase 20）：可选总字节上限（按 mtime 新→旧保留，至少保留最新 1 份） */
  maxTotalBytes?: number;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  const remaining: Array<{ full: string; mtimeMs: number; size: number }> = [];
  for (const entry of await safeReaddir(params.dir)) {
    if (!entry.isFile() || !params.match(entry.name)) continue;
    const full = join(params.dir, entry.name);
    try {
      const st = await stat(full);
      if (st.mtimeMs >= params.cutoffMs) {
        if (params.maxTotalBytes !== undefined) {
          remaining.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        }
        continue;
      }
      await rm(full, { force: true });
      stats.deleted++;
      stats.bytesFreed += st.size;
    } catch (err) {
      if (isArtifactRetentionEnoent(err)) {
        logger.debug('制品保留：条目已不存在（并发清理/轮转，跳过）', {
          file: full,
        });
      } else {
        logger.warn('制品保留：删除失败（跳过该条目）', {
          file: full,
          error: String(err),
        });
      }
    }
  }
  if (
    params.maxTotalBytes !== undefined &&
    params.maxTotalBytes > 0 &&
    remaining.length > 0
  ) {
    remaining.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full)
    );
    let keptBytes = 0;
    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const withinBudget =
        keptBytes + item.size <= params.maxTotalBytes || i === 0;
      if (withinBudget) {
        keptBytes += item.size;
        continue;
      }
      try {
        await rm(item.full, { force: true });
        stats.deleted++;
        stats.bytesFreed += item.size;
      } catch (err) {
        if (isArtifactRetentionEnoent(err)) {
          logger.debug('制品保留：超预算条目已不存在（跳过）', {
            file: item.full,
          });
        } else {
          logger.warn('制品保留：超预算删除失败（跳过该条目）', {
            file: item.full,
            error: String(err),
          });
        }
      }
    }
  }
  return stats;
}

/**
 * 清理 rollback 快照：`snapshots/session_<id>/<轮次>/`。
 *
 * 双重判据（任一命中即删）：① 超过 `snapshotKeepDays`；② 该会话内**按 mtime 降序**排在第
 * `snapshotKeepRoundsPerSession` 之后的轮次。最新 1 轮**恒定保留**（`index >= keep` 且 keep ≥ 1）。
 * 清理后若会话目录已空则一并移除（避免留下空壳目录影响巡检）。
 */
async function pruneSnapshotsByAge(params: {
  dir: string;
  cutoffMs: number;
  keepRoundsPerSession: number;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  const keep = Math.max(1, Math.floor(params.keepRoundsPerSession));

  for (const sessionEntry of await safeReaddir(params.dir)) {
    if (
      !sessionEntry.isDirectory() ||
      !sessionEntry.name.startsWith('session_')
    ) {
      continue;
    }
    const sessionDir = join(params.dir, sessionEntry.name);
    const rounds = (await safeReaddir(sessionDir)).filter((e) =>
      e.isDirectory()
    );
    if (rounds.length === 0) continue;

    // 按 mtime 降序（最新在前）——排序失败按名字降序兜底（轮次目录名通常递增）
    const withTime: Array<{ name: string; mtimeMs: number }> = [];
    for (const round of rounds) {
      const full = join(sessionDir, round.name);
      try {
        const st = await stat(full);
        withTime.push({ name: round.name, mtimeMs: st.mtimeMs });
      } catch (err) {
        if (isArtifactRetentionEnoent(err)) {
          logger.debug('制品保留：快照轮次已不存在（跳过）', { dir: full });
        } else {
          logger.warn('制品保留：快照轮次 stat 失败（跳过）', {
            dir: full,
            error: String(err),
          });
        }
      }
    }
    withTime.sort(
      (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)
    );

    for (let i = 0; i < withTime.length; i++) {
      const round = withTime[i];
      const tooOld = round.mtimeMs < params.cutoffMs;
      const beyondKeep = i >= keep;
      if (!tooOld && !beyondKeep) continue;
      const full = join(sessionDir, round.name);
      try {
        const bytes = await sizeOf(full);
        await rm(full, { recursive: true, force: true });
        stats.deleted++;
        stats.bytesFreed += bytes;
      } catch (err) {
        if (isArtifactRetentionEnoent(err)) {
          logger.debug('制品保留：快照轮次已不存在（跳过）', { dir: full });
        } else {
          logger.warn('制品保留：删除快照轮次失败（跳过）', {
            dir: full,
            error: String(err),
          });
        }
      }
    }

    // 会话目录清空后移除（空目录会让巡检误判"有制品"）
    try {
      const left = await readdir(sessionDir);
      if (left.length === 0) await rmdir(sessionDir);
    } catch {
      // @ignore-catch — 目录已删/非空/被占用均无需处理
    }
  }
  return stats;
}

/**
 * 按"龄 + 份数"清理**目录型**制品（`artifacts/eventloop-blocks/<stamp>/`）。
 *
 * 与 `pruneFilesByAge` 的差别：探针一次产出的是一个**目录**（profile + 摘要），
 * 且产生速率与阻塞频率绑定 ⇒ 除年龄外还需**份数上限**（最新优先保留）。
 */
async function pruneDirsByAgeAndCount(params: {
  dir: string;
  cutoffMs: number;
  maxCount: number;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  const entries = (await safeReaddir(params.dir)).filter((e) =>
    e.isDirectory()
  );
  if (entries.length === 0) return stats;

  const withTime: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    const full = join(params.dir, entry.name);
    try {
      const st = await stat(full);
      withTime.push({ name: entry.name, mtimeMs: st.mtimeMs });
    } catch (err) {
      if (isArtifactRetentionEnoent(err)) {
        logger.debug('制品保留：探针产物已不存在（跳过）', { dir: full });
      } else {
        logger.warn('制品保留：探针产物 stat 失败（跳过）', {
          dir: full,
          error: String(err),
        });
      }
    }
  }
  withTime.sort(
    (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)
  );

  const keep = Math.max(1, Math.floor(params.maxCount));
  for (let i = 0; i < withTime.length; i++) {
    const item = withTime[i];
    const tooOld = item.mtimeMs < params.cutoffMs;
    const beyondKeep = i >= keep;
    if (!tooOld && !beyondKeep) continue;
    const full = join(params.dir, item.name);
    try {
      const bytes = await sizeOf(full);
      await rm(full, { recursive: true, force: true });
      stats.deleted++;
      stats.bytesFreed += bytes;
    } catch (err) {
      if (isArtifactRetentionEnoent(err)) {
        logger.debug('制品保留：探针产物已不存在（跳过）', { dir: full });
      } else {
        logger.warn('制品保留：删除探针产物失败（跳过）', {
          dir: full,
          error: String(err),
        });
      }
    }
  }
  return stats;
}

/** 2026-12-26：按龄清理 `migrations/` 下顶层旧备份目录（仅目录，不碰普通文件） */
/**
 * 2026-12-26（Phase 13）：递归清理 `raw/inbound/auto_ingest` 下超龄普通文件并移除空目录。
 * 只接受目标目录；不跟随符号链接，不触碰其他 raw 文件。
 */
async function pruneLegacyAutoIngestRaw(params: {
  rawDir: string;
  cutoffMs: number;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  const root = join(params.rawDir, 'inbound', 'auto_ingest');
  const walk = async (dir: string): Promise<void> => {
    const entries = await safeReaddir(dir);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        const st = await lstat(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!st.isFile() || st.mtimeMs >= params.cutoffMs) continue;
        const bytes = st.size;
        await rm(full, { force: true });
        stats.deleted += 1;
        stats.bytesFreed += bytes;
      } catch (err) {
        if (isArtifactRetentionEnoent(err)) {
          logger.debug('制品保留：auto_ingest 条目已不存在（跳过）', {
            path: full,
          });
        } else {
          logger.warn('制品保留：清理遗留 auto_ingest 失败（跳过）', {
            path: full,
            error: String(err),
          });
        }
      }
    }
    try {
      const rest = await readdir(dir);
      if (rest.length === 0 && dir !== root) {
        await rmdir(dir);
      }
    } catch {
      // @ignore-catch — 空目录清理失败不影响已删除文件统计
    }
  };
  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return stats;
  } catch {
    // @ignore-catch — 遗留目录不存在属正常路径
    return stats;
  }
  await walk(root);
  return stats;
}

async function pruneOldSubdirectories(params: {
  dir: string;
  cutoffMs: number;
  skip?: (name: string) => boolean;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  for (const entry of await safeReaddir(params.dir)) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    if (params.skip?.(entry.name)) continue;
    const full = join(params.dir, entry.name);
    try {
      const st = await stat(full);
      if (st.mtimeMs >= params.cutoffMs) continue;
      const bytes = await sizeOf(full);
      await rm(full, { recursive: true, force: true });
      stats.deleted += 1;
      stats.bytesFreed += bytes;
    } catch (err) {
      if (isArtifactRetentionEnoent(err)) {
        logger.debug('制品保留：旧迁移备份已不存在（跳过）', { dir: full });
      } else {
        logger.warn('制品保留：删除旧迁移备份失败（跳过）', {
          dir: full,
          error: String(err),
        });
      }
    }
  }
  return stats;
}

const TERMINAL_PLAN_STATUSES = new Set([
  'completed',
  'failed',
  'aborted',
  'cancelled',
]);

/**
 * 2026-12-26（Phase 33）：清理超龄**终态**计划文件；pending/running、缺时间、
 * 损坏或非 JSON 文件一律保留（fail-safe，不猜测计划状态）。
 */
async function pruneTerminalPlanFiles(params: {
  dir: string;
  cutoffMs: number;
}): Promise<RetentionStats> {
  const stats = emptyStats();
  for (const entry of await safeReaddir(params.dir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = join(params.dir, entry.name);
    try {
      const parsed: unknown = JSON.parse(await readFile(full, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        continue;
      }
      const record = parsed as Record<string, unknown>;
      const status = typeof record.status === 'string' ? record.status : '';
      if (!TERMINAL_PLAN_STATUSES.has(status)) continue;
      const rawTime =
        record.completedAt ?? record.lastHeartbeatAt ?? record.createdAt;
      const timeMs =
        typeof rawTime === 'number'
          ? rawTime
          : typeof rawTime === 'string'
            ? Date.parse(rawTime)
            : NaN;
      if (!Number.isFinite(timeMs) || timeMs >= params.cutoffMs) continue;
      const st = await stat(full);
      await rm(full, { force: true });
      stats.deleted += 1;
      stats.bytesFreed += st.size;
    } catch (err) {
      if (isArtifactRetentionEnoent(err)) {
        logger.debug('制品保留：旧计划文件已不存在（跳过）', { file: full });
      } else {
        logger.warn('制品保留：读取/删除旧计划失败（跳过）', {
          file: full,
          error: String(err),
        });
      }
    }
  }
  return stats;
}

/**
 * 执行一次制品保留（幂等、可重复调用）。
 *
 * 由 `SessionGateway.startPruneInterval` 的 5 分钟节拍一并驱动（复用既有生命周期，
 * 不新造定时器）；也可在 CLI/运维路径手动调用。
 */
export async function runArtifactRetention(
  params: RunArtifactRetentionParams = {}
): Promise<ArtifactRetentionReport> {
  enterPhase('retention:run');
  try {
    const policy: ArtifactRetentionPolicy = {
      ...DEFAULT_ARTIFACT_RETENTION,
      ...params.policy,
    };
    const now = params.now ?? Date.now();
    const started = Date.now();

    const tracesDir = params.dirs?.traces ?? resolveDataSubDir('traces');
    const checkpointsDir =
      params.dirs?.checkpoints ?? resolveDataSubDir('checkpoints');
    const snapshotsDir = params.dirs?.snapshots ?? resolveSnapshotsDir();
    const otelTracesDir =
      params.dirs?.otelTraces ?? resolveDataSubDir('otel-traces');
    const logsDir = params.dirs?.logs ?? resolveDataSubDir('logs');
    const transcriptsDir =
      params.dirs?.transcripts ?? resolveDataSubDir('transcripts');
    const toolResultsDir =
      params.dirs?.toolResults ?? resolveDataSubDir('tool-results');
    // 测试显式传 dirs 时若未注入 runLogs 则跳过，避免扫描生产数据目录
    const runLogsDir = params.dirs
      ? params.dirs.runLogs
      : resolveDataSubDir('run-logs');
    // 事件循环阻塞探针产物：`artifacts/eventloop-blocks/<stamp>/`。
    // 目录名与 `diagnostics/loopProbe` 的 `LOOP_PROBE_DIR_NAME` 同值 ——
    // 由 `artifactRetention.test.ts` 断言两者一致（防漂移），此处刻意不做跨层 import
    // 以免把 `node:inspector` 拉进会话模块的启动图。
    const eventLoopBlocksDir =
      params.dirs?.eventLoopBlocks ??
      join(resolveDataSubDir('artifacts'), 'eventloop-blocks');

    const traces = await pruneFilesByAge({
      dir: tracesDir,
      cutoffMs: now - policy.traceKeepDays * MS_PER_DAY,
      match: (n) => n.startsWith('trace_') && n.endsWith('.jsonl'),
      maxTotalBytes: policy.traceMaxTotalBytes,
    });
    const checkpoints = await pruneFilesByAge({
      dir: checkpointsDir,
      cutoffMs: now - policy.checkpointKeepDays * MS_PER_DAY,
      match: (n) => n.startsWith('checkpoint-') && n.endsWith('.json'),
    });
    const snapshots = await pruneSnapshotsByAge({
      dir: snapshotsDir,
      cutoffMs: now - policy.snapshotKeepDays * MS_PER_DAY,
      keepRoundsPerSession: policy.snapshotKeepRoundsPerSession,
    });
    // D3 补充（2026-09-22）：以下四类原先**完全没有清理**（实测 logs 498MB / otel-traces 37MB
    // / transcripts 27MB / tool-results 26MB），与 traces 同构 —— 都是"按日或按次追加、只增不减"。
    const otelTraces = await pruneFilesByAge({
      dir: otelTracesDir,
      cutoffMs: now - policy.otelTraceKeepDays * MS_PER_DAY,
      // 按日命名（<date>.jsonl）；活跃写入的是**当天**文件，由年龄判据保护
      match: (n) => n.endsWith('.jsonl'),
    });
    const logs = await pruneFilesByAge({
      dir: logsDir,
      cutoffMs: now - policy.logKeepDays * MS_PER_DAY,
      // 只删**轮转件** `app.log.<时间戳>`：活跃的 `app.log` 无该前缀（不匹配），
      // 其它 logger 的 `*.log` 同样不匹配 ⇒ 活跃文件与异构日志一律不碰
      match: (n) => n.startsWith('app.log.'),
    });
    const transcripts = await pruneFilesByAge({
      dir: transcriptsDir,
      cutoffMs: now - policy.transcriptKeepDays * MS_PER_DAY,
      match: (n) => n.endsWith('.jsonl'),
    });
    const toolResults = await pruneFilesByAge({
      dir: toolResultsDir,
      cutoffMs: now - policy.toolResultKeepDays * MS_PER_DAY,
      match: (n) => n.endsWith('.txt'),
    });
    const runLogs = runLogsDir
      ? await pruneFilesByAge({
          dir: runLogsDir,
          cutoffMs: now - policy.runLogKeepDays * MS_PER_DAY,
          match: (n) => n.endsWith('.jsonl'),
        })
      : emptyStats();
    // 2026-12-26（Phase 8）：FTS 派生索引孤儿分片清理。
    // 测试显式注入 dirs 时必须同时提供 ftsIndex/sessions/sessionKernel 才执行。
    const ftsIndexable = params.dirs
      ? Boolean(
          params.dirs.ftsIndex &&
          params.dirs.sessions &&
          params.dirs.sessionKernel
        )
      : true;
    let ftsIndex = emptyStats();
    if (ftsIndexable) {
      const ftsResult = await pruneOrphanFtsShards({
        indexDir: params.dirs?.ftsIndex ?? resolveDataSubDir('fts-index'),
        sessionsDir: params.dirs?.sessions ?? resolveDataSubDir('sessions'),
        kernelDir:
          params.dirs?.sessionKernel ?? resolveDataSubDir('session-kernel'),
      });
      ftsIndex = {
        deleted: ftsResult.removedCount,
        bytesFreed: ftsResult.removedBytes,
      };
    }
    // #2789：会话超大行隔离产物按既有制品保留节拍周期回收；测试传 dirs 时需显式注入 sessions，避免误扫生产。
    let quarantineArtifacts = emptyStats();
    const quarantineSessionsDir = params.dirs
      ? params.dirs.sessions
      : resolveDataSubDir('sessions');
    if (quarantineSessionsDir) {
      try {
        const cleaned = await cleanupQuarantinedEventArtifactsInSessionsRoot(
          quarantineSessionsDir,
          { now }
        );
        quarantineArtifacts = {
          deleted: cleaned.removedFiles,
          bytesFreed: cleaned.freedBytes,
        };
      } catch (err) {
        logger.warn('隔离产物周期清理失败（下一轮重试）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 2026-12-26（Phase 8）：旧迁移回滚备份目录按龄保留。
    const migrationsDir = params.dirs
      ? params.dirs.migrations
      : resolveDataSubDir('migrations');
    const migrations = migrationsDir
      ? await pruneOldSubdirectories({
          dir: migrationsDir,
          cutoffMs: now - policy.migrationBackupKeepDays * MS_PER_DAY,
        })
      : emptyStats();
    // 2026-12-26（Phase 13）：知识库遗留 inbound/auto_ingest 按龄清理。
    // 测试显式注入 dirs 时必须提供 knowledgeRaw 才执行，防误扫生产。
    const knowledgeRawDir = params.dirs
      ? params.dirs.knowledgeRaw
      : resolveKnowledgeRawDir();
    const knowledgeLegacyAutoIngest = knowledgeRawDir
      ? await pruneLegacyAutoIngestRaw({
          rawDir: knowledgeRawDir,
          cutoffMs: now - policy.legacyAutoIngestKeepDays * MS_PER_DAY,
        })
      : emptyStats();
    // 2026-12-26（Phase 23）：backups 根目录手动快照按龄保留；永不触碰受管 app 目录。
    const backupsRoot = params.dirs
      ? params.dirs.backups
      : join(resolveDataDir(), 'backups');
    const manualBackups = backupsRoot
      ? await pruneOldSubdirectories({
          dir: backupsRoot,
          cutoffMs: now - policy.manualBackupKeepDays * MS_PER_DAY,
          skip: (name) => name === 'app',
        })
      : emptyStats();
    // 2026-12-26（Phase 33）：终态计划按龄保留（测试显式传 dirs 未注入则跳过）。
    const plansDir = params.dirs
      ? params.dirs.plans
      : resolveDataSubDir('plans');
    const plans = plansDir
      ? await pruneTerminalPlanFiles({
          dir: plansDir,
          cutoffMs: now - policy.planKeepDays * MS_PER_DAY,
        })
      : emptyStats();
    const eventLoopBlocks = await pruneDirsByAgeAndCount({
      dir: eventLoopBlocksDir,
      cutoffMs: now - policy.eventLoopBlockKeepDays * MS_PER_DAY,
      maxCount: policy.eventLoopBlockMaxCount,
    });
    // A3（2026-11-05）：inbox 终态行回收（缺省不触碰 DB，见 `purgeInbox` 的注入说明）
    const inbox = await pruneInboxRows(
      params.purgeInbox,
      now - policy.inboxKeepDays * MS_PER_DAY
    );

    const report: ArtifactRetentionReport = {
      traces,
      checkpoints,
      snapshots,
      otelTraces,
      logs,
      transcripts,
      toolResults,
      runLogs,
      ftsIndex,
      migrations,
      knowledgeLegacyAutoIngest,
      manualBackups,
      quarantineArtifacts,
      plans,
      eventLoopBlocks,
      inbox,
      elapsedMs: Date.now() - started,
    };

    const deletedTotal =
      traces.deleted +
      checkpoints.deleted +
      snapshots.deleted +
      otelTraces.deleted +
      logs.deleted +
      transcripts.deleted +
      toolResults.deleted +
      runLogs.deleted +
      ftsIndex.deleted +
      migrations.deleted +
      knowledgeLegacyAutoIngest.deleted +
      manualBackups.deleted +
      quarantineArtifacts.deleted +
      plans.deleted +
      eventLoopBlocks.deleted +
      inbox.deleted;
    // 无删除时保持静默（每 5 分钟一条噪音日志没有价值）；有删除则记录可核对的口径
    if (deletedTotal > 0) {
      const withMb = (s: RetentionStats): RetentionStats & { mb: number } => ({
        ...s,
        mb: +(s.bytesFreed / 1048576).toFixed(1),
      });
      logger.info('制品保留：已清理过期制品', {
        traces: withMb(traces),
        checkpoints: withMb(checkpoints),
        snapshots: withMb(snapshots),
        otelTraces: withMb(otelTraces),
        logs: withMb(logs),
        transcripts: withMb(transcripts),
        toolResults: withMb(toolResults),
        runLogs: withMb(runLogs),
        ftsIndex: withMb(ftsIndex),
        migrations: withMb(migrations),
        knowledgeLegacyAutoIngest: withMb(knowledgeLegacyAutoIngest),
        manualBackups: withMb(manualBackups),
        quarantineArtifacts: withMb(quarantineArtifacts),
        plans: withMb(plans),
        eventLoopBlocks: withMb(eventLoopBlocks),
        inbox,
        policy,
        elapsedMs: report.elapsedMs,
      });
    }
    return report;
  } finally {
    exitPhase('retention:run');
  }
}

/**
 * 制品保留的**进程级调度器**（2026-11-04，附录 B1）。
 *
 * 为什么需要它：保留逻辑此前只挂在 `SessionGateway.startPruneInterval()` 里，
 * 而该方法被 `if (this.pruner)` 包着，且 `initialize()` 是**懒调用**
 * （实测启动后 gateway 从未 `initialize()`）⇒ `runArtifactRetention()` 永不执行：
 * `data/traces` 15.1 GB、8 天前的文件仍在、日志「制品保留」0 次命中。
 *
 * 口径：
 * - 幂等（重复调用直接返回），可由 bootstrap 与会话网关任一方启动；
 * - 启动即跑一次（清理积压），之后按 `intervalMs`（默认 5 分钟）重复；
 * - `unref()`：不阻止进程退出；
 * - 单轮失败只 warn，不抛出（沿用 `runArtifactRetention` 内部逐条目容错）。
 */
const DEFAULT_RETENTION_INTERVAL_MS = MS_PER_MINUTE * 5;
let retentionTimer: ReturnType<typeof setInterval> | null = null;
/** P2：调度器单飞（上一轮清理未结束时跳过本轮，避免重叠删除/统计互相干扰） */
let retentionRun: Promise<void> | null = null;

/** A3：生产路径 —— 交给 `runtime` 的 InboxManager（动态导入，避免静态耦合与启动图膨胀） */
async function purgeInboxRows(cutoffMs: number): Promise<number> {
  const { inboxManager } =
    await import('@openliri/service/runtime/InboxManager');
  return inboxManager.purgeOlderThanAllScopes(cutoffMs);
}

/** A3：inbox 回收的容错壳（未注入 ⇒ 空统计；失败只 warn，不阻断文件清理） */
async function pruneInboxRows(
  purge: RunArtifactRetentionParams['purgeInbox'],
  cutoffMs: number
): Promise<RetentionStats> {
  if (!purge) return emptyStats();
  try {
    return { deleted: await purge(cutoffMs), bytesFreed: 0 };
  } catch (err) {
    logger.warn('inbox 归档回收失败（下一轮重试）', { error: String(err) });
    return emptyStats();
  }
}

export function ensureArtifactRetentionScheduler(
  intervalMs: number = DEFAULT_RETENTION_INTERVAL_MS
): void {
  if (retentionTimer) return;
  const runOnce = (): void => {
    if (retentionRun) {
      logger.info('制品保留上一轮仍在执行，跳过本轮');
      return;
    }
    retentionRun = runArtifactRetention({ purgeInbox: purgeInboxRows })
      .then(() => undefined)
      .catch((err: unknown) => {
        logger.warn('制品保留执行失败（下一轮重试）', { error: String(err) });
      })
      .finally(() => {
        retentionRun = null;
      });
  };
  runOnce();
  retentionTimer = setInterval(runOnce, intervalMs);
  retentionTimer.unref?.();
  logger.info('制品保留调度器已启动', { intervalMs });
}

/** 停止调度器（幂等；进程退出/测试清理用） */
export function stopArtifactRetentionScheduler(): void {
  if (!retentionTimer) return;
  clearInterval(retentionTimer);
  retentionTimer = null;
}
