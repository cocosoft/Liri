/**
 * GitHub #630：recordCycleMetrics 并发更新串行化不丢计数。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { readMetrics, recordCycleMetrics } from '@modules/dream/DreamMetrics';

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
});
