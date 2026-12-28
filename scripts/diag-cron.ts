/**
 * 定时任务只读诊断（P2-3，2026-12-09）
 *
 * 把本轮手工 SQL 诊断固化为脚本：默认**只读**打开 app.db，输出 JSON。
 * 巡检项：
 *   1. `cron_jobs` 状态分布；
 *   2. 冻结 `running`（心跳/启动时间早于阈值；阈值与 `CRON_RUNNING_JOB_STALE_MS` 同口径）；
 *   3. 暂停残留（`state='paused'` 但 `next_run_at` 非空）；
 *   4. 重投 legacy 可疑行（`replayed_at>0 AND owner_token=''`，无法区分真完成与崩溃）；
 *   5. 重投陈旧占位（`replayed_at=0 AND claimed_at>0` 且早于租约 TTL，可被接管）；
 *   6. ended 任务数（`state='completed'`，信息项不计入 issues）；
 *   7. 投递队列积压（pending 超过阈值）、重试耗尽（failed 或 attempts>=max_attempts）、
 *      陈旧 processing 占位（`updated_at` 早于 stale 阈值，待投递预留孤儿）；
 *   8. 时区/时间异常（cron/rrule 缺/非法 IANA 时区、与应用时区漂移、`next_run_at` 非法、schedule JSON 损坏）。
 *
 * 用法（仓库根）：
 *   bun run scripts/diag-cron.ts [--db <path>] [--stale-min 5] [--replay-ttl-min 10]
 *                               [--queue-backlog-threshold 100]
 *                               [--limit 100] [--app-timezone <IANA>] [--fail-on-issues]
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
import { getApplicationTimezone } from '../packages/tasks/src/tasks/cron/CronService';

/** 与 `CRON_RUNNING_JOB_STALE_MS` 同口径（5min） */
const DEFAULT_STALE_MIN = 5;
/** 与 `DELIVERY_REPLAY_CLAIM_TTL_MS` 同口径（10min） */
const DEFAULT_REPLAY_TTL_MIN = 10;
const DEFAULT_LIMIT = 100;
/** 投递队列 pending 积压阈值（超过后计 1 类 issue，具体超出数见 summary.deliveryQueueBacklog） */
const DEFAULT_QUEUE_BACKLOG = 100;

interface Options {
  dbPath: string;
  staleMin: number;
  replayTtlMin: number;
  backlogThreshold: number;
  limit: number;
  failOnIssues: boolean;
  appTimezone: string;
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

  const readApplicationTimezone = (): string => {
    const raw = readValue('--app-timezone')?.trim();
    if (raw && isValidIanaTimeZone(raw)) return raw;
    return getApplicationTimezone();
  };

  return {
    dbPath: readValue('--db') ?? join(resolveDataDir(), 'app.db'),
    staleMin: readNumber('--stale-min', DEFAULT_STALE_MIN),
    replayTtlMin: readNumber('--replay-ttl-min', DEFAULT_REPLAY_TTL_MIN),
    backlogThreshold: Math.floor(
      readNumber('--queue-backlog-threshold', DEFAULT_QUEUE_BACKLOG)
    ),
    limit: Math.max(1, Math.floor(readNumber('--limit', DEFAULT_LIMIT))),
    failOnIssues: argv.includes('--fail-on-issues'),
    appTimezone: readApplicationTimezone(),
  };
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { name: string } | null;
  return !!row;
}

function tableColumns(db: Database, name: string): Set<string> {
  const rows = db.query(`PRAGMA table_info(${name})`).all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((row) => row.name));
}

function isValidIanaTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    // @ignore-catch — 非法 IANA 时区以 false 如实返回给诊断结论
    return false;
  }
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
      backlogThreshold: options.backlogThreshold,
      limit: options.limit,
      appTimezone: options.appTimezone,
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

    // 6) ended 任务（信息项，不计入 issues）
    if (tableExists(db, 'cron_jobs')) {
      const ended = db
        .query(
          `SELECT COUNT(*) AS count FROM cron_jobs WHERE state = 'completed'`
        )
        .get() as { count: number } | null;
      checks.endedTasks = ended?.count ?? 0;
    } else {
      checks.endedTasks = null;
    }

    // 7) 投递队列：积压 / 重试耗尽 / 陈旧 processing 占位
    if (tableExists(db, 'delivery_queue')) {
      const statusRows = db
        .query(
          `SELECT COALESCE(status, '(null)') AS status, COUNT(*) AS count
             FROM delivery_queue GROUP BY status`
        )
        .all() as Array<{ status: string; count: number }>;
      const stats = {
        pending: 0,
        processing: 0,
        completed: 0,
        failed: 0,
        total: 0,
      };
      for (const row of statusRows) {
        stats.total += row.count;
        if (row.status === 'pending') stats.pending = row.count;
        else if (row.status === 'processing') stats.processing = row.count;
        else if (row.status === 'completed') stats.completed = row.count;
        else if (row.status === 'failed') stats.failed = row.count;
      }
      checks.deliveryQueueStats = stats;
      const backlogExceeded = Math.max(
        0,
        stats.pending - options.backlogThreshold
      );
      checks.deliveryQueueBacklog =
        backlogExceeded > 0
          ? {
              pending: stats.pending,
              threshold: options.backlogThreshold,
              exceeded: backlogExceeded,
            }
          : null;
      const exhausted = db
        .query(
          `SELECT id, job_id, status, attempts, max_attempts, last_error, updated_at
             FROM delivery_queue
            WHERE status = 'failed' OR attempts >= max_attempts
            ORDER BY updated_at ASC
            LIMIT ?`
        )
        .all(options.limit) as Array<Record<string, string | number | null>>;
      checks.deliveryRetryExhausted = exhausted.map((row) => ({
        ...row,
        updatedAt: iso(row.updated_at as number | null),
      }));
      const staleProcessingBefore = now - options.staleMin * 60_000;
      const staleProcessing = db
        .query(
          `SELECT id, job_id, status, attempts, max_attempts, updated_at
             FROM delivery_queue
            WHERE status = 'processing' AND updated_at < ?
            ORDER BY updated_at ASC
            LIMIT ?`
        )
        .all(staleProcessingBefore, options.limit) as Array<
        Record<string, string | number | null>
      >;
      checks.deliveryStaleProcessing = staleProcessing.map((row) => ({
        ...row,
        updatedAt: iso(row.updated_at as number | null),
      }));
    } else {
      checks.deliveryQueueStats = null;
      checks.deliveryQueueBacklog = null;
      checks.deliveryRetryExhausted = null;
      checks.deliveryStaleProcessing = null;
      (report.missingTables as string[] | undefined) ??= [];
      (report.missingTables as string[]).push('delivery_queue');
    }

    // 8) 时区/时间异常
    const timezoneAnomalies: Array<Record<string, unknown>> = [];
    if (tableExists(db, 'cron_jobs')) {
      const columns = tableColumns(db, 'cron_jobs');
      if (columns.has('schedule')) {
        const nextRunExpr = columns.has('next_run_at')
          ? 'next_run_at'
          : 'NULL AS next_run_at';
        const rows = db
          .query(
            `SELECT id, name, state, schedule, ${nextRunExpr}
               FROM cron_jobs ORDER BY id ASC LIMIT ?`
          )
          .all(options.limit) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const issues: string[] = [];
          let tz: string | null = null;
          let schedule: Record<string, unknown> | null = null;
          try {
            if (typeof row.schedule !== 'string' || !row.schedule) {
              throw new Error('schedule missing');
            }
            const parsed: unknown = JSON.parse(row.schedule);
            if (!parsed || typeof parsed !== 'object') {
              throw new Error('schedule not object');
            }
            schedule = parsed as Record<string, unknown>;
            tz = typeof schedule.tz === 'string' ? schedule.tz : null;
          } catch {
            // @ignore-catch — 损坏 schedule 记录为异常项并继续扫描下一行
            issues.push('invalid_schedule_json');
          }
          if (schedule) {
            const ruleKind =
              schedule.kind === 'cron' || schedule.kind === 'rrule';
            if (tz && !isValidIanaTimeZone(tz)) {
              issues.push('invalid_timezone');
            } else if (ruleKind && !tz) {
              issues.push('missing_timezone');
            } else if (ruleKind && tz !== options.appTimezone) {
              issues.push('timezone_mismatch');
            }
          }
          const nextRunAt = row.next_run_at;
          if (
            typeof nextRunAt === 'string' &&
            nextRunAt &&
            !Number.isFinite(Date.parse(nextRunAt))
          ) {
            issues.push('invalid_next_run_at');
          }
          if (issues.length > 0) {
            timezoneAnomalies.push({
              id: row.id,
              name: row.name,
              state: row.state,
              timezone: tz,
              expectedTimezone: options.appTimezone,
              nextRunAt,
              issues,
            });
          }
        }
      }
      checks.timezoneAnomalies = timezoneAnomalies;
    } else {
      checks.timezoneAnomalies = null;
    }

    const counts = {
      endedTasks: typeof checks.endedTasks === 'number' ? checks.endedTasks : 0,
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
      deliveryQueueBacklog:
        checks.deliveryQueueBacklog &&
        typeof checks.deliveryQueueBacklog === 'object' &&
        'exceeded' in checks.deliveryQueueBacklog
          ? Number(
              (checks.deliveryQueueBacklog as { exceeded: number }).exceeded
            )
          : 0,
      deliveryRetryExhausted: Array.isArray(checks.deliveryRetryExhausted)
        ? checks.deliveryRetryExhausted.length
        : 0,
      deliveryStaleProcessing: Array.isArray(checks.deliveryStaleProcessing)
        ? checks.deliveryStaleProcessing.length
        : 0,
      timezoneAnomalies: Array.isArray(checks.timezoneAnomalies)
        ? checks.timezoneAnomalies.length
        : 0,
    };
    const totalIssues =
      counts.staleRunning +
      counts.pausedResidue +
      counts.replayLegacySuspicious +
      counts.replayStaleClaims +
      counts.deliveryQueueBacklog +
      counts.deliveryRetryExhausted +
      counts.deliveryStaleProcessing +
      counts.timezoneAnomalies;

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
