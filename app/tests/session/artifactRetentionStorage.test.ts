import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runArtifactRetention } from '../../../packages/service/src/session/ArtifactRetention';
import { FTSIndexStore } from '../../../packages/service/src/session/persistence/FTSIndexStore';

const dirs: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-retention-storage-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DAY = 24 * 60 * 60 * 1000;

describe('ArtifactRetention：FTS 孤儿分片与旧迁移备份', () => {
  it('清理 FTS 孤儿分片并保留已知会话/占位分片', async () => {
    const root = newRoot();
    const dirsBundle = {
      traces: join(root, 'traces'),
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
      ftsIndex: join(root, 'fts-index'),
      sessions: join(root, 'sessions'),
      sessionKernel: join(root, 'session-kernel'),
      migrations: join(root, 'migrations'),
    };
    for (const dir of [
      dirsBundle.traces,
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
      dirsBundle.ftsIndex,
      dirsBundle.migrations,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    mkdirSync(join(dirsBundle.sessions, 'p1', 'session_live'), {
      recursive: true,
    });
    mkdirSync(join(dirsBundle.sessionKernel, 's_kernel_live'), {
      recursive: true,
    });
    const store = new FTSIndexStore(dirsBundle.ftsIndex);
    const entry = { docCount: 1, contentLength: 1, termCount: 1, bytes: 1 };
    await store.writeManifest({
      version: 1,
      totalLength: 3,
      shards: {
        session_live: entry,
        kernel_live: entry,
        session_gone: entry,
      },
    });
    mkdirSync(join(dirsBundle.ftsIndex, 'shards'), { recursive: true });
    writeFileSync(store.shardPath('session_gone'), 'x'.repeat(64));

    const report = await runArtifactRetention({ dirs: dirsBundle });
    expect(report.ftsIndex.deleted).toBe(1);
    expect(report.ftsIndex.bytesFreed).toBe(64);
    expect(existsSync(store.shardPath('session_gone'))).toBe(false);
  });

  it('Phase 33：仅清理超龄终态计划，保留活跃/近期/损坏计划', async () => {
    const root = newRoot();
    const plansDir = join(root, 'plans');
    mkdirSync(plansDir, { recursive: true });
    const oldIso = new Date(Date.now() - 45 * DAY).toISOString();
    const recentIso = new Date(Date.now() - 5 * DAY).toISOString();
    const writePlan = (name: string, obj: unknown): number => {
      const content = JSON.stringify(obj);
      writeFileSync(join(plansDir, name), content);
      return Buffer.byteLength(content);
    };
    const deletedBytes = [
      writePlan('plan_old_completed.json', {
        id: 'old_completed',
        status: 'completed',
        createdAt: oldIso,
        completedAt: oldIso,
      }),
      writePlan('plan_old_failed.json', {
        id: 'old_failed',
        status: 'failed',
        createdAt: oldIso,
        lastHeartbeatAt: oldIso,
      }),
      writePlan('plan_old_aborted.json', {
        id: 'old_aborted',
        status: 'aborted',
        createdAt: oldIso,
      }),
      writePlan('plan_old_cancelled.json', {
        id: 'old_cancelled',
        status: 'cancelled',
        createdAt: oldIso,
      }),
    ].reduce((a, b) => a + b, 0);
    writePlan('plan_recent_completed.json', {
      id: 'recent_completed',
      status: 'completed',
      createdAt: recentIso,
      completedAt: recentIso,
    });
    writePlan('plan_old_pending.json', {
      id: 'old_pending',
      status: 'pending',
      createdAt: oldIso,
    });
    writePlan('plan_old_running.json', {
      id: 'old_running',
      status: 'running',
      createdAt: oldIso,
      lastHeartbeatAt: oldIso,
    });
    writeFileSync(join(plansDir, 'plan_corrupt.json'), '{not-json');
    const dirsBundle = {
      traces: join(root, 'traces'),
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
      plans: plansDir,
    };
    for (const dir of [
      dirsBundle.traces,
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    const report = await runArtifactRetention({
      dirs: dirsBundle,
      policy: { planKeepDays: 30 },
    });
    expect(report.plans.deleted).toBe(4);
    expect(report.plans.bytesFreed).toBe(deletedBytes);
    for (const gone of [
      'plan_old_completed.json',
      'plan_old_failed.json',
      'plan_old_aborted.json',
      'plan_old_cancelled.json',
    ]) {
      expect(existsSync(join(plansDir, gone))).toBe(false);
    }
    for (const kept of [
      'plan_recent_completed.json',
      'plan_old_pending.json',
      'plan_old_running.json',
      'plan_corrupt.json',
    ]) {
      expect(existsSync(join(plansDir, kept))).toBe(true);
    }
  });

  it('仅清理 backups 根目录手动快照超龄目录，永不触碰受管 app', async () => {
    const root = newRoot();
    const backupsDir = join(root, 'backups');
    mkdirSync(join(backupsDir, 'app'), { recursive: true });
    mkdirSync(join(backupsDir, 'session-kernel-enable-old'), {
      recursive: true,
    });
    mkdirSync(join(backupsDir, 'session-next-phase-recent'), {
      recursive: true,
    });
    writeFileSync(join(backupsDir, 'app', 'app-old.db'), 'a'.repeat(40));
    writeFileSync(
      join(backupsDir, 'session-kernel-enable-old', 'old.json'),
      'b'.repeat(30)
    );
    writeFileSync(
      join(backupsDir, 'session-next-phase-recent', 'recent.json'),
      'c'
    );
    writeFileSync(join(backupsDir, 'loose.json'), 'd');
    const oldTime = new Date(Date.now() - 45 * DAY);
    utimesSync(join(backupsDir, 'app'), oldTime, oldTime);
    utimesSync(join(backupsDir, 'app', 'app-old.db'), oldTime, oldTime);
    utimesSync(join(backupsDir, 'session-kernel-enable-old'), oldTime, oldTime);
    const dirsBundle = {
      traces: join(root, 'traces'),
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
      backups: backupsDir,
    };
    for (const dir of [
      dirsBundle.traces,
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    const report = await runArtifactRetention({
      dirs: dirsBundle,
      policy: { manualBackupKeepDays: 30 },
    });
    expect(report.manualBackups.deleted).toBe(1);
    expect(report.manualBackups.bytesFreed).toBe(30);
    expect(existsSync(join(backupsDir, 'session-kernel-enable-old'))).toBe(
      false
    );
    expect(existsSync(join(backupsDir, 'session-next-phase-recent'))).toBe(
      true
    );
    expect(existsSync(join(backupsDir, 'app', 'app-old.db'))).toBe(true);
    expect(existsSync(join(backupsDir, 'loose.json'))).toBe(true);
  });

  it('traces 同时执行年龄清理与总字节预算，超预算删最旧并保留最新', async () => {
    const root = newRoot();
    const tracesDir = join(root, 'traces');
    mkdirSync(tracesDir, { recursive: true });
    const oldFile = join(tracesDir, 'trace_old.jsonl');
    const midFile = join(tracesDir, 'trace_mid.jsonl');
    const newFile = join(tracesDir, 'trace_new.jsonl');
    writeFileSync(oldFile, 'a'.repeat(45));
    writeFileSync(midFile, 'b'.repeat(60));
    writeFileSync(newFile, 'c'.repeat(60));
    const now = Date.now();
    utimesSync(oldFile, new Date(now - 10 * DAY), new Date(now - 10 * DAY));
    utimesSync(
      midFile,
      new Date(now - 2 * 60 * 60 * 1000),
      new Date(now - 2 * 60 * 60 * 1000)
    );
    utimesSync(newFile, new Date(now - 60 * 1000), new Date(now - 60 * 1000));
    const dirsBundle = {
      traces: tracesDir,
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
    };
    for (const dir of [
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    const report = await runArtifactRetention({
      dirs: dirsBundle,
      policy: { traceKeepDays: 7, traceMaxTotalBytes: 100 },
    });
    expect(report.traces.deleted).toBe(2);
    expect(report.traces.bytesFreed).toBe(105);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(midFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
  });

  it('仅清理知识库 legacy inbound/auto_ingest 超龄文件，保留近期与其它 raw', async () => {
    const root = newRoot();
    const rawDir = join(root, 'knowledge', 'raw');
    const oldFile = join(
      rawDir,
      'inbound',
      'auto_ingest',
      '2026',
      '10',
      'old.json'
    );
    const recentFile = join(
      rawDir,
      'inbound',
      'auto_ingest',
      '2026',
      '12',
      'recent.json'
    );
    const topRaw = join(rawDir, 'top.md');
    const otherInbound = join(rawDir, 'inbound', 'other', 'old.txt');
    mkdirSync(join(rawDir, 'inbound', 'auto_ingest', '2026', '10'), {
      recursive: true,
    });
    mkdirSync(join(rawDir, 'inbound', 'auto_ingest', '2026', '12'), {
      recursive: true,
    });
    mkdirSync(join(rawDir, 'inbound', 'other'), { recursive: true });
    writeFileSync(oldFile, 'x'.repeat(50));
    writeFileSync(recentFile, 'recent');
    writeFileSync(topRaw, 'top');
    writeFileSync(otherInbound, 'other');
    const oldTime = new Date(Date.now() - 45 * DAY);
    utimesSync(oldFile, oldTime, oldTime);
    utimesSync(topRaw, oldTime, oldTime);
    utimesSync(otherInbound, oldTime, oldTime);

    const dirsBundle = {
      traces: join(root, 'traces'),
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
      knowledgeRaw: rawDir,
    };
    for (const dir of [
      dirsBundle.traces,
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    const report = await runArtifactRetention({
      dirs: dirsBundle,
      policy: { legacyAutoIngestKeepDays: 30 },
    });
    expect(report.knowledgeLegacyAutoIngest.deleted).toBe(1);
    expect(report.knowledgeLegacyAutoIngest.bytesFreed).toBe(50);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(recentFile)).toBe(true);
    expect(existsSync(topRaw)).toBe(true);
    expect(existsSync(otherInbound)).toBe(true);
  });

  it('旧迁移备份目录按龄清理，近期目录与普通文件保留', async () => {
    const root = newRoot();
    const migrations = join(root, 'migrations');
    mkdirSync(join(migrations, 'old-migration'), { recursive: true });
    writeFileSync(
      join(migrations, 'old-migration', 'backup.json'),
      'x'.repeat(50)
    );
    const oldTime = new Date(Date.now() - 45 * DAY);
    utimesSync(join(migrations, 'old-migration'), oldTime, oldTime);
    mkdirSync(join(migrations, 'recent-migration'), { recursive: true });
    writeFileSync(join(migrations, 'recent-migration', 'backup.json'), 'y');
    writeFileSync(join(migrations, 'loose-file.txt'), 'z');

    const dirsBundle = {
      traces: join(root, 'traces'),
      checkpoints: join(root, 'checkpoints'),
      snapshots: join(root, 'snapshots'),
      otelTraces: join(root, 'otel-traces'),
      logs: join(root, 'logs'),
      transcripts: join(root, 'transcripts'),
      toolResults: join(root, 'tool-results'),
      runLogs: join(root, 'run-logs'),
      eventLoopBlocks: join(root, 'eventloop-blocks'),
      migrations,
    };
    for (const dir of [
      dirsBundle.traces,
      dirsBundle.checkpoints,
      dirsBundle.snapshots,
      dirsBundle.otelTraces,
      dirsBundle.logs,
      dirsBundle.transcripts,
      dirsBundle.toolResults,
      dirsBundle.runLogs,
      dirsBundle.eventLoopBlocks,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    const report = await runArtifactRetention({
      dirs: dirsBundle,
      policy: { migrationBackupKeepDays: 30 },
    });
    expect(report.migrations.deleted).toBe(1);
    expect(report.migrations.bytesFreed).toBeGreaterThan(0);
    expect(existsSync(join(migrations, 'old-migration'))).toBe(false);
    expect(existsSync(join(migrations, 'recent-migration'))).toBe(true);
    expect(existsSync(join(migrations, 'loose-file.txt'))).toBe(true);
  });
});
