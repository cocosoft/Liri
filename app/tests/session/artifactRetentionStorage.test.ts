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

  it('旧迁移备份目录按龄清理，近期目录与普通文件保留', async () => {
    const root = newRoot();
    const migrations = join(root, 'migrations');
    mkdirSync(join(migrations, 'old-migration'), { recursive: true });
    writeFileSync(join(migrations, 'old-migration', 'backup.json'), 'x'.repeat(50));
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
