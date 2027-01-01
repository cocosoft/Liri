/**
 * Issue #2786：超大行隔离产物需有界保留/清理，覆盖 .bak-oversized / .oversized / .quarantine tmp。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  cleanupQuarantinedEventArtifactsForFile,
  cleanupQuarantinedEventArtifactsInSessionsRoot,
} from '@modules/session/storage/oversizedEventLineQuarantine';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

function touch(path: string, size: number, mtimeMs: number): void {
  writeFileSync(path, Buffer.alloc(size, 0x61));
  const date = new Date(mtimeMs);
  utimesSync(path, date, date);
}

describe('隔离产物清理', () => {
  test('按 mtime/TTL 清理旧备份、外置行与残留 tmp，保留新鲜文件与活动文件', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-cleanup-'));
    dirs.push(root);
    const sessionDir = join(root, '57971aa3', 'session_old');
    mkdirSync(sessionDir, { recursive: true });
    const now = 1_800_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const old = now - 8 * day;
    const recent = now - 60 * 60 * 1000;
    const base = join(sessionDir, 'events.jsonl');
    writeFileSync(base, '{"type":"user/message"}\n');
    touch(`${base}.bak-oversized-100`, 10, old);
    touch(`${base}.oversized-100.jsonl`, 20, old);
    touch(`${base}.quarantine-100.tmp`, 30, now - 2 * 60 * 60 * 1000);
    touch(`${base}.bak-oversized-200`, 40, recent);
    touch(`${base}.quarantine-200.tmp`, 50, now - 60 * 1000);
    touch(join(sessionDir, 'unrelated.txt'), 60, old);

    const result = await cleanupQuarantinedEventArtifactsInSessionsRoot(root, {
      now,
      maxAgeMs: 7 * day,
      tmpMaxAgeMs: 60 * 60 * 1000,
    });
    expect(result.removedFiles).toBe(3);
    expect(result.freedBytes).toBe(60);
    expect(existsSync(`${base}.bak-oversized-100`)).toBe(false);
    expect(existsSync(`${base}.oversized-100.jsonl`)).toBe(false);
    expect(existsSync(`${base}.quarantine-100.tmp`)).toBe(false);
    expect(existsSync(`${base}.bak-oversized-200`)).toBe(true);
    expect(existsSync(`${base}.quarantine-200.tmp`)).toBe(true);
    expect(existsSync(join(sessionDir, 'unrelated.txt'))).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  test('runArtifactRetention 周期路径清理会话隔离产物并计入报告', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-retention-'));
    dirs.push(root);
    const sessionDir = join(root, '57971aa3', 'session_old');
    mkdirSync(sessionDir, { recursive: true });
    const now = 1_800_000_000_000;
    const base = join(sessionDir, 'events.jsonl');
    writeFileSync(base, '{}\n');
    touch(`${base}.bak-oversized-1`, 11, now - 8 * 24 * 60 * 60 * 1000);
    touch(`${base}.quarantine-1.tmp`, 13, now - 2 * 60 * 60 * 1000);
    const { runArtifactRetention } = await import(
      '@modules/session/ArtifactRetention'
    );
    const report = await runArtifactRetention({
      dirs: { sessions: root },
      now,
    });
    expect(report.quarantineArtifacts).toEqual({
      deleted: 2,
      bytesFreed: 24,
    });
    expect(existsSync(`${base}.bak-oversized-1`)).toBe(false);
    expect(existsSync(`${base}.quarantine-1.tmp`)).toBe(false);
  });

  test('总量预算：未过期产物超预算时删除最旧、保留最新（文件入口）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-budget-file-'));
    dirs.push(root);
    const now = 1_800_000_000_000;
    const base = join(root, 'events.jsonl');
    writeFileSync(base, '{}\n');
    touch(`${base}.bak-oversized-1`, 60, now - 2 * 60 * 60 * 1000);
    touch(`${base}.oversized-2.jsonl`, 60, now - 60 * 60 * 1000);
    const result = await cleanupQuarantinedEventArtifactsForFile(base, {
      now,
      maxTotalBytes: 80,
    });
    expect(result.removedFiles).toBe(1);
    expect(result.freedBytes).toBe(60);
    expect(existsSync(`${base}.bak-oversized-1`)).toBe(false);
    expect(existsSync(`${base}.oversized-2.jsonl`)).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  test('总量预算跨 sessions 根聚合，保留最新并释放超限空间', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-budget-root-'));
    dirs.push(root);
    const now = 1_800_000_000_000;
    const a = join(root, 'hash', 'session_old');
    const b = join(root, 'hash', 'session_new');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const baseA = join(a, 'events.jsonl');
    const baseB = join(b, 'events.jsonl');
    writeFileSync(baseA, '{}\n');
    writeFileSync(baseB, '{}\n');
    touch(`${baseA}.bak-oversized-1`, 60, now - 2 * 60 * 60 * 1000);
    touch(`${baseB}.oversized-2.jsonl`, 60, now - 60 * 60 * 1000);
    const result = await cleanupQuarantinedEventArtifactsInSessionsRoot(root, {
      now,
      maxTotalBytes: 80,
    });
    expect(result.removedFiles).toBe(1);
    expect(result.freedBytes).toBe(60);
    expect(existsSync(`${baseA}.bak-oversized-1`)).toBe(false);
    expect(existsSync(`${baseB}.oversized-2.jsonl`)).toBe(true);
  });

  test('单会话文件入口只清理同目录对应 events.jsonl 产物', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quarantine-cleanup-file-'));
    dirs.push(root);
    const now = 1_800_000_000_000;
    const base = join(root, 'events.jsonl');
    writeFileSync(base, '{}\n');
    touch(`${base}.bak-oversized-1`, 5, now - 10 * 24 * 60 * 60 * 1000);
    touch(`${base}.oversized-1.jsonl`, 7, now - 10 * 24 * 60 * 60 * 1000);
    const result = await cleanupQuarantinedEventArtifactsForFile(base, {
      now,
    });
    expect(result.removedFiles).toBe(2);
    expect(result.freedBytes).toBe(12);
    expect(existsSync(`${base}.bak-oversized-1`)).toBe(false);
    expect(existsSync(`${base}.oversized-1.jsonl`)).toBe(false);
    expect(existsSync(base)).toBe(true);
  });
});
