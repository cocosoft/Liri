/**
 * GitHub #630：recordCycleMetrics 并发更新串行化不丢计数。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { readMetrics, recordCycleMetrics } from '@modules/dream/DreamMetrics';
import { DreamPersistence } from '@modules/dream/DreamPersistence';
import { acquireMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';

const dirs: string[] = [];
const previousOverride = getUserDataDirOverride();

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('DreamMetrics 并发更新（#630）', () => {
  it('N 次并发 recordCycleMetrics 计数完整累加', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-metrics-concurrent-'));
    dirs.push(dir);
    setUserDataDirOverride(dir);

    const N = 10;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        recordCycleMetrics({
          source: 'idle',
          status: 'completed',
          durationMs: i + 1,
          memoriesCreated: 1,
          memoriesRefined: 1,
          coldArchived: 1,
          soulUpdated: true,
          userProfileUpdated: true,
          soulConflicts: 1,
        })
      )
    );

    const metrics = await readMetrics();
    expect(metrics['dream.cycle.total'].idle).toBe(N);
    expect(metrics['dream.memories.created_total']).toBe(N);
    expect(metrics['dream.memories.refined_total']).toBe(N);
    expect(metrics['dream.memories.cold_archived_total']).toBe(N);
    expect(metrics['dream.soul.patches_applied_total']).toBe(N);
    expect(metrics['dream.user.patches_applied_total']).toBe(N);
    expect(metrics['dream.soul.conflicts_total']).toBe(N);
  });

  it('readMetrics 返回独立默认对象，不污染后续读取（#649）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-metrics-default-'));
    dirs.push(dir);
    setUserDataDirOverride(dir);
    const first = await readMetrics();
    first['dream.cycle.total'].idle = 99;
    const second = await readMetrics();
    expect(second['dream.cycle.total'].idle).toBeUndefined();
  });

  it('DreamPersistence 非数组记录文件回退空数组且可重建（#646）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-persistence-shape-'));
    dirs.push(dir);
    setUserDataDirOverride(dir);
    const dreamDir = join(dir, 'data', 'dream');
    mkdirSync(dreamDir, { recursive: true });
    writeFileSync(join(dreamDir, 'dream_records.json'), '{}');

    const persistence = new DreamPersistence();
    await persistence.load();
    expect(persistence.getAllRecords()).toEqual([]);
    expect(persistence.getLastCompletedAt()).toBe(0);

    await persistence.save({
      cycleId: 'c1',
      startedAt: 1,
      completedAt: 2,
      triggerSource: 'manual',
      status: 'completed',
      snapshotTime: 1,
      sessionsScanned: 0,
      sessionsProcessed: 0,
      knowledgeFilesProcessed: 0,
      memoriesCreated: 0,
      memoriesRefined: 0,
      knowledgeFilesUpdated: 0,
      soulUpdated: false,
      userProfileUpdated: false,
      processedSessionIds: [],
      processedKnowledgeFiles: [],
      memoryCount: 0,
      insights: [],
      errors: [],
      soulConflicts: 0,
      userConflicts: 0,
    } as never);
    const reloaded = new DreamPersistence();
    await reloaded.load();
    expect(reloaded.getAllRecords()).toHaveLength(1);
  });

  it('DreamPersistence.save / recordCycleMetrics 持锁期间等待（#648）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-lock-'));
    dirs.push(dir);
    setUserDataDirOverride(dir);
    const dreamDir = join(dir, 'data', 'dream');
    const persistence = new DreamPersistence();
    const lock = await acquireMemoryWriteLock(dreamDir);

    let metricsDone = false;
    let saveDone = false;
    const metricsPromise = recordCycleMetrics({
      source: 'idle',
      status: 'completed',
      durationMs: 1,
      memoriesCreated: 1,
      memoriesRefined: 1,
      coldArchived: 1,
      soulUpdated: true,
      userProfileUpdated: true,
      soulConflicts: 1,
    }).then(() => {
      metricsDone = true;
    });
    const savePromise = persistence
      .save({
        cycleId: 'c-lock',
        startedAt: 1,
        completedAt: 2,
        triggerSource: 'manual',
        status: 'completed',
        snapshotTime: 1,
        sessionsScanned: 0,
        sessionsProcessed: 0,
        knowledgeFilesProcessed: 0,
        memoriesCreated: 0,
        memoriesRefined: 0,
        knowledgeFilesUpdated: 0,
        soulUpdated: false,
        userProfileUpdated: false,
        processedSessionIds: [],
        processedKnowledgeFiles: [],
        memoryCount: 0,
        insights: [],
        errors: [],
        soulConflicts: 0,
        userConflicts: 0,
      } as never)
      .then(() => {
        saveDone = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(metricsDone).toBe(false);
    expect(saveDone).toBe(false);
    await lock.release();
    await Promise.all([metricsPromise, savePromise]);
    expect(metricsDone).toBe(true);
    expect(saveDone).toBe(true);
    expect(existsSync(join(dreamDir, '.memory-write.lock'))).toBe(false);
    expect((await readMetrics())['dream.cycle.total'].idle).toBe(1);
  });
});
