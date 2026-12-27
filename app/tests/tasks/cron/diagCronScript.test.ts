// MIT License
// Copyright (c) 2026 190615273@qq.com

/// <reference types="bun-types/sqlite" />

/**
 * `scripts/diag-cron.ts` 只读诊断契约（P2-3，2026-12-09）
 *
 * 用临时库验证五类巡检项的计数口径，以及 `--fail-on-issues` 的退出码语义。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const repoRoot = join(import.meta.dir, '../../../..');
const dbPath = join(
  tmpdir(),
  `liri-diag-cron-${Date.now()}-${Math.floor(performance.now())}.db`
);

function seed(): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE cron_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'scheduled',
      enabled INTEGER NOT NULL DEFAULT 1,
      running_at_ms INTEGER,
      heartbeat_at INTEGER,
      next_run_at TEXT,
      paused_at INTEGER,
      paused_reason TEXT,
      last_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      schedule TEXT
    );
    CREATE TABLE channel_delivery_replays (
      delivery_id TEXT PRIMARY KEY,
      replayed_at INTEGER NOT NULL DEFAULT 0,
      claimed_at INTEGER NOT NULL DEFAULT 0,
      owner_token TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE delivery_queue (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_retry_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const now = Date.now();
  const validSchedule = JSON.stringify({
    kind: 'cron',
    expr: '0 9 * * *',
    tz: 'UTC',
    display: '每天 09:00',
  });
  const insertJob = db.prepare(
    `INSERT INTO cron_jobs (id, name, state, running_at_ms, heartbeat_at, next_run_at, schedule)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  insertJob.run(
    'stale',
    '冻结运行',
    'running',
    now - 900_000,
    now - 900_000,
    null,
    validSchedule
  );
  insertJob.run(
    'fresh',
    '在跑运行',
    'running',
    now - 1000,
    now - 1000,
    null,
    validSchedule
  );
  insertJob.run(
    'paused',
    '暂停残留',
    'paused',
    null,
    null,
    new Date(now + 3_600_000).toISOString(),
    validSchedule
  );
  insertJob.run(
    'ended',
    '已完成任务',
    'completed',
    null,
    null,
    null,
    validSchedule
  );
  insertJob.run(
    'bad-tz',
    '非法时区',
    'scheduled',
    null,
    null,
    new Date(now + 3_600_000).toISOString(),
    JSON.stringify({
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'Mars/Olympus',
      display: 'x',
    })
  );
  insertJob.run(
    'bad-next',
    '非法下次时间',
    'scheduled',
    null,
    null,
    'not-a-date',
    validSchedule
  );
  insertJob.run(
    'drift-tz',
    '时区漂移',
    'scheduled',
    null,
    null,
    new Date(now + 3_600_000).toISOString(),
    JSON.stringify({
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'Asia/Shanghai',
      display: 'x',
    })
  );
  insertJob.run(
    'missing-rrule-tz',
    'RRULE 缺时区',
    'scheduled',
    null,
    null,
    new Date(now + 3_600_000).toISOString(),
    JSON.stringify({
      kind: 'rrule',
      rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      display: 'x',
    })
  );

  const insertReplay = db.prepare(
    `INSERT INTO channel_delivery_replays (delivery_id, replayed_at, claimed_at, owner_token)
     VALUES (?, ?, ?, ?)`
  );
  insertReplay.run('legacy', now, 0, '');
  insertReplay.run('stale-claim', 0, now - 1_200_000, 'token-1');

  const insertDelivery = db.prepare(
    `INSERT INTO delivery_queue
       (id, job_id, payload, status, attempts, max_attempts, last_error, created_at, updated_at)
     VALUES (?, ?, '{}', ?, ?, ?, ?, ?, ?)`
  );
  const createdAt = new Date(now).toISOString();
  insertDelivery.run(
    'q-pending-1',
    'job-1',
    'pending',
    0,
    5,
    null,
    createdAt,
    now
  );
  insertDelivery.run(
    'q-pending-2',
    'job-2',
    'pending',
    0,
    5,
    null,
    createdAt,
    now
  );
  insertDelivery.run(
    'q-failed',
    'job-3',
    'failed',
    5,
    5,
    'deliver_failed',
    createdAt,
    now
  );
  insertDelivery.run(
    'q-stale-processing',
    'job-4',
    'processing',
    1,
    5,
    null,
    createdAt,
    now - 900_000
  );
  db.close();
}

function runDiag(extra: string[] = []) {
  const proc = spawnSync(
    process.execPath,
    [
      'run',
      'scripts/diag-cron.ts',
      '--db',
      dbPath,
      '--limit',
      '10',
      '--app-timezone',
      'UTC',
      ...extra,
    ],
    { cwd: repoRoot, encoding: 'utf8' }
  );
  const stdout = proc.stdout ?? '';
  return {
    exitCode: proc.status ?? 1,
    stdout,
    report: JSON.parse(stdout) as {
      ok: boolean;
      summary: Record<string, number>;
      options?: { appTimezone?: string };
      checks?: {
        timezoneAnomalies?: Array<{
          id: string;
          issues: string[];
          expectedTimezone?: string;
        }>;
      };
    },
  };
}

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch {
        // @ignore-catch — Windows 下可能仍被占用
      }
    }
  }
});

describe('scripts/diag-cron.ts（只读诊断）', () => {
  it('巡检项计数正确（含 ended/投递队列/时区），默认退出码 0', () => {
    seed();
    const { exitCode, report } = runDiag();

    expect(exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.summary.endedTasks).toBe(1);
    expect(report.summary.staleRunning).toBe(1);
    expect(report.summary.pausedResidue).toBe(1);
    expect(report.summary.replayLegacySuspicious).toBe(1);
    expect(report.summary.replayStaleClaims).toBe(1);
    expect(report.summary.deliveryQueueBacklog).toBe(0);
    expect(report.summary.deliveryRetryExhausted).toBe(1);
    expect(report.summary.deliveryStaleProcessing).toBe(1);
    expect(report.summary.timezoneAnomalies).toBe(4);
    expect(report.summary.totalIssues).toBe(10);
  });

  it('时区漂移与 rrule 缺时区按应用时区口径检出', () => {
    const { report } = runDiag();
    expect(report.options?.appTimezone).toBe('UTC');
    expect(report.summary.timezoneAnomalies).toBe(4);
    const anomalies = report.checks?.timezoneAnomalies ?? [];
    const drift = anomalies.find((item) => item.id === 'drift-tz');
    expect(drift?.issues).toContain('timezone_mismatch');
    expect(drift?.expectedTimezone).toBe('UTC');
    const missing = anomalies.find(
      (item) => item.id === 'missing-rrule-tz'
    );
    expect(missing?.issues).toContain('missing_timezone');
  });

  it('队列积压阈值可配置并计入 issues', () => {
    const { exitCode, report } = runDiag(['--queue-backlog-threshold', '1']);
    expect(exitCode).toBe(0);
    expect(report.summary.deliveryQueueBacklog).toBe(1);
    expect(report.summary.totalIssues).toBe(11);
  });

  it('--fail-on-issues 且有异常 ⇒ 退出码 2', () => {
    const { exitCode } = runDiag(['--fail-on-issues']);
    expect(exitCode).toBe(2);
  });
});
