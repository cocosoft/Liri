/**
 * 定时任务只读诊断（P2-3，2026-12-09）
 *
 * 把本轮手工 SQL 诊断固化为脚本：默认**只读**打开 app.db，输出 JSON。
 * 巡检项：
 *   1. `cron_jobs` 状态分布；
 *   2. 冻结 `running`（心跳/启动时间早于阈值；阈值与 `CRON_RUNNING_JOB_STALE_MS` 同口径）；
 *   3. 暂停残留（`state='paused'` 但 `next_run_at` 非空）；
 *   4. 重投 legacy 可疑行（`replayed_at>0 AND owner_token=''`，无法区分真完成与崩溃）；
 *   5. 重投陈旧占位（`replayed_at=0 AND claimed_at>0` 且早于租约 TTL，可被接管）。
 *
 * 用法（仓库根）：
 *   bun run scripts/diag-cron.ts [--db <path>] [--stale-min 5] [--replay-ttl-min 10]
 *                               [--limit 100] [--fail-on-issues]
 *
 * 退出码：扫描成功 = 0（发现异常也返回 0，除非显式 `--fail-on-issues` ⇒ 2）；
 *         DB 不存在 = 0（JSON 标 `ok:false`，便于干净环境夜间巡检不误红）；扫描异常 = 1。
 *
 * 说明：重投租约 TTL 的运行时真源是
 * `packages/channels/src/channels/monitoring/DeliveryTraceStore.ts#DELIVERY_REPLAY_CLAIM_TTL_MS`（10min）；
 * 本脚本默认值与之对齐，可用 `--replay-ttl-min` 覆盖，不反向依赖该模块（避免脚本拉起通道依赖图）。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { resolveDataDir } from '../packages/infra/src/environment';

/** 与 `CRON_RUNNING_JOB_STALE_MS` 同口径（5min） */
const DEFAULT_STALE_MIN = 5;
/** 与 `DELIVERY_REPLAY_CLAIM_TTL_MS` 同口径（10min） */
const DEFAULT_REPLAY_TTL_MIN = 10;
const DEFAULT_LIMIT = 100;

interface Options {
  dbPath: string;
  staleMin: number;
  replayTtlMin: number;
  limit: number;
  failOnIssues: boolean;
}

function parseArgs(argv: string[]): Options {
  const readValue = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    if (index < 0) return undefined;
    return argv[index + 1];
  };
  const readNumber = (name: string, fallback: number): number => {
    const raw = readValue(name);
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };

  return {
    dbPath: readValue('--db') ?? join(resolveDataDir(), 'app.db'),
    staleMin: readNumber('--stale-min', DEFAULT_STALE_MIN),
    replayTtlMin: readNumber('--replay-ttl-min', DEFAULT_REPLAY_TTL_MIN),
    limit: Math.max(1, Math.floor(readNumber('--limit', DEFAULT_LIMIT))),
    failOnIssues: argv.includes('--fail-on-issues'),
  };
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { name: string } | null;
  return !!row;
}

function iso(ms: number | null | undefined): string | null {
  if (!ms || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const generatedAt = new Date().toISOString();
  const now = Date.now();

  const report: Record<string, unknown> = {
    generatedAt,
    dbPath: options.dbPath,
    options: {
      staleMin: options.staleMin,
      replayTtlMin: options.replayTtlMin,
      limit: options.limit,
    },
  };

  if (!existsSync(options.dbPath)) {
    report.ok = false;
    report.reason = 'db_not_found';
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  }

  let db: Database | null = null;
  try {
    db = new Database(options.dbPath, { readonly: true });
    db.exec('PRAGMA query_only = ON');

    const checks: Record<string, unknown> = {};
    report.checks = checks;

    // 1) 状态分布
    if (tableExists(db, 'cron_jobs')) {
      const states = db
        .query(
          `SELECT COALESCE(state, '(null)') AS state, COUNT(*) AS count
             FROM cron_jobs GROUP BY state ORDER BY count DESC`
        )
        .all() as Array<{ state: string; count: number }>;
      checks.stateDistribution = states;
    } else {
      checks.stateDistribution = null;
      report.missingTables = ['cron_jobs'];
    }

    // 2) 冻结 running（心跳 / 启动时间早于阈值）
    const staleBefore = now - options.staleMin * 60_000;
    if (tableExists(db, 'cron_jobs')) {
      const rows = db
        .query(
          `SELECT id, name, state, enabled, running_at_ms, heartbeat_at,
                  last_run_at, last_status, last_error
             FROM cron_jobs
            WHERE state = 'running'
              AND COALESCE(heartbeat_at, running_at_ms, 0) < ?
            ORDER BY COALESCE(heartbeat_at, running_at_ms, 0) ASC
            LIMIT ?`
        )
        .all(staleBefore, options.limit) as Array<
        Record<string, string | number | null>
      >;
      checks.staleRunning = rows.map((row) => ({
        ...row,
        runningAt: iso(row.running_at_ms as number | null),
        heartbeatAt: iso(row.heartbeat_at as number | null),
      }));
    }

    // 3) 暂停残留（paused 仍持有 next_run_at）
    if (tableExists(db, 'cron_jobs')) {
      const rows = db
        .query(
          `SELECT id, name, state, enabled, next_run_at, paused_at, paused_reason
             FROM cron_jobs
            WHERE state = 'paused' AND next_run_at IS NOT NULL
            ORDER BY next_run_at ASC
            LIMIT ?`
        )
        .all(options.limit) as Array<Record<string, unknown>>;
      checks.pausedResidue = rows;
    }

    // 4) 重投 legacy 可疑行（旧版本 claim 直接写 replayed_at，无 owner_token）
    const hasReplays = tableExists(db, 'channel_delivery_replays');
    if (hasReplays) {
      const legacy = db
        .query(
          `SELECT delivery_id, replayed_at, claimed_at, owner_token
             FROM channel_delivery_replays
            WHERE replayed_at > 0 AND owner_token = ''
            ORDER BY replayed_at DESC
            LIMIT ?`
        )
        .all(options.limit) as Array<Record<string, string | number>>;
      checks.replayLegacySuspicious = legacy.map((row) => ({
        ...row,
        replayedAt: iso(row.replayed_at as number),
      }));

      // 5) 重投陈旧占位（已 claim 但未完成，且超过租约 TTL ⇒ 可被接管）
      const claimBefore = now - options.replayTtlMin * 60_000;
      const staleClaims = db
        .query(
          `SELECT delivery_id, replayed_at, claimed_at, owner_token
             FROM channel_delivery_replays
            WHERE replayed_at = 0 AND claimed_at > 0 AND claimed_at < ?
            ORDER BY claimed_at ASC
            LIMIT ?`
        )
        .all(claimBefore, options.limit) as Array<
        Record<string, string | number>
      >;
      checks.replayStaleClaims = staleClaims.map((row) => ({
        ...row,
        claimedAt: iso(row.claimed_at as number),
      }));
    } else {
      checks.replayLegacySuspicious = null;
      checks.replayStaleClaims = null;
      (report.missingTables as string[] | undefined) ??= [];
      (report.missingTables as string[]).push('channel_delivery_replays');
    }

    const counts = {
      staleRunning: Array.isArray(checks.staleRunning)
        ? checks.staleRunning.length
        : 0,
      pausedResidue: Array.isArray(checks.pausedResidue)
        ? checks.pausedResidue.length
        : 0,
      replayLegacySuspicious: Array.isArray(checks.replayLegacySuspicious)
        ? checks.replayLegacySuspicious.length
        : 0,
      replayStaleClaims: Array.isArray(checks.replayStaleClaims)
        ? checks.replayStaleClaims.length
        : 0,
    };
    const totalIssues =
      counts.staleRunning +
      counts.pausedResidue +
      counts.replayLegacySuspicious +
      counts.replayStaleClaims;

    report.ok = true;
    report.summary = { ...counts, totalIssues };
    // 列表按 --limit 截断：命中数可能大于返回行数
    report.truncatedTo = options.limit;

    console.log(JSON.stringify(report, null, 2));
    const exitCode = options.failOnIssues && totalIssues > 0 ? 2 : 0;
    db.close();
    process.exit(exitCode);
  } catch (err) {
    report.ok = false;
    report.reason = 'scan_failed';
    report.error = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify(report, null, 2));
    try {
      db?.close();
    } catch {
      // @ignore-catch — 关闭失败不改变诊断结论
    }
    process.exit(1);
  }
}

main();
