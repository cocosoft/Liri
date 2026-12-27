/**
 * GitHub #594：写锁竞争指标计数、reset 与 stats 格式化。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireMemoryWriteLock,
  getMemoryWriteLockMetrics,
  resetMemoryWriteLockMetrics,
} from '@openliri/infra/memory/utils/MemoryWriteLock';
import { formatMemoryStatsText } from '../../src/entrypoints/mcp-memory';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-lock-metrics-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  resetMemoryWriteLockMetrics();
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('写锁竞争指标（#594）', () => {
  it('立即获取/竞争超时/陈旧抢占/失败计数与 reset', async () => {
    resetMemoryWriteLockMetrics();
    const dir = makeDir();

    const immediate = await acquireMemoryWriteLock(dir);
    expect(getMemoryWriteLockMetrics().immediateAcquisitions).toBe(1);
    expect(getMemoryWriteLockMetrics().acquisitions).toBe(1);

    await expect(
      acquireMemoryWriteLock(dir, { timeoutMs: 20, pollMs: 5 })
    ).rejects.toThrow(/超时/);
    let metrics = getMemoryWriteLockMetrics();
    expect(metrics.contentions).toBe(1);
    expect(metrics.acquireFailures).toBe(1);
    await immediate.release();

    const lockPath = join(dir, '.memory-write.lock');
    writeFileSync(lockPath, JSON.stringify({ token: 'old' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const reclaimed = await acquireMemoryWriteLock(dir, { staleMs: 50 });
    metrics = getMemoryWriteLockMetrics();
    expect(metrics.staleReclaims).toBe(1);
    expect(metrics.contentions).toBe(2); // 超时 acquire + 抢陈旧锁各计一次竞争
    await reclaimed.release();

    const copy = getMemoryWriteLockMetrics();
    copy.acquisitions = 999;
    expect(getMemoryWriteLockMetrics().acquisitions).toBe(2);
    resetMemoryWriteLockMetrics();
    expect(getMemoryWriteLockMetrics().acquisitions).toBe(0);
  });

  it('MCP stats 格式化携带 writeLock 字段', () => {
    const writeLock = getMemoryWriteLockMetrics();
    const parsed = JSON.parse(
      formatMemoryStatsText(
        { total: 0, byType: {}, recent: 0, totalSize: 0 },
        undefined,
        undefined,
        undefined,
        writeLock
      )
    );
    expect(parsed.stats.writeLock).toEqual(writeLock);
  });
});
