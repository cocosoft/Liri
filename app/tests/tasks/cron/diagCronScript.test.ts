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
      last_error TEXT
    );
    CREATE TABLE channel_delivery_replays (
      delivery_id TEXT PRIMARY KEY,
      replayed_at INTEGER NOT NULL DEFAULT 0,
      claimed_at INTEGER NOT NULL DEFAULT 0,
      owner_token TEXT NOT NULL DEFAULT ''
    );
  `);

  const now = Date.now();
  const insertJob = db.prepare(
    `INSERT INTO cron_jobs (id, name, state, running_at_ms, heartbeat_at, next_run_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  insertJob.run(
    'stale',
    '冻结运行',
    'running',
    now - 900_000,
    now - 900_000,
    null
  );
  insertJob.run('fresh', '在跑运行', 'running', now - 1000, now - 1000, null);
  insertJob.run(
    'paused',
    '暂停残留',
    'paused',
    null,
    null,
    new Date(now + 3_600_000).toISOString()
  );

  const insertReplay = db.prepare(
    `INSERT INTO channel_delivery_replays (delivery_id, replayed_at, claimed_at, owner_token)
     VALUES (?, ?, ?, ?)`
  );
  insertReplay.run('legacy', now, 0, '');
  insertReplay.run('stale-claim', 0, now - 1_200_000, 'token-1');
  db.close();
}

function runDiag(extra: string[] = []) {
  const proc = spawnSync(
    process.execPath,
    ['run', 'scripts/diag-cron.ts', '--db', dbPath, '--limit', '10', ...extra],
    { cwd: repoRoot, encoding: 'utf8' }
  );
  const stdout = proc.stdout ?? '';
  return {
    exitCode: proc.status ?? 1,
    stdout,
    report: JSON.parse(stdout) as {
      ok: boolean;
      summary: Record<string, number>;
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
  it('五类巡检项计数正确，默认退出码 0', () => {
    seed();
    const { exitCode, report } = runDiag();

    expect(exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.summary.staleRunning).toBe(1);
    expect(report.summary.pausedResidue).toBe(1);
    expect(report.summary.replayLegacySuspicious).toBe(1);
    expect(report.summary.replayStaleClaims).toBe(1);
    expect(report.summary.totalIssues).toBe(4);
  });

  it('--fail-on-issues 且有异常 ⇒ 退出码 2', () => {
    const { exitCode } = runDiag(['--fail-on-issues']);
    expect(exitCode).toBe(2);
  });
});
