/**
 * GitHub #91 集成回归：AutoDream 被门槛跳过（executeAutoDream 返回 false）时，
 * 真实周期的最终记录必须为 skipped，且补发 DREAM_SKIPPED 而不是 DREAM_FAILED。
 *
 * 只替换进程外依赖（记忆单例 / 知识回写 / AutoDream / DB 镜像），
 * 周期本身走真实的 UnifiedDreamCycle.execute 流程。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { UnifiedDreamCycle } from '@modules/dream/UnifiedDreamCycle';
import { DreamPersistence } from '@modules/dream/DreamPersistence';
import * as dreamCycleDbModule from '@modules/dream/DreamCycleDb';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import * as chronosModule from '@openliri/infra/chronos';
import * as memoryManagerModule from '@openliri/infra/memory/MemoryManager';
import * as memoryDreamModule from '@openliri/infra/memory/consolidation/MemoryDreamService';
import { globalEventBus, SystemEvents } from '@openliri/kernel';
import {
  setLoopRunStoreForTest,
  type LoopRunInput,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

describe('UnifiedDreamCycle 门槛跳过（集成）', () => {
  it('executeAutoDream=false ⇒ record.status=skipped 且只发 DREAM_SKIPPED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-gate-cycle-'));
    const prevOverride = getUserDataDirOverride();
    const previousLoopStore = null;
    const loopRecords: LoopRunInput[] = [];
    const events: string[] = [];
    const skippedSubscription = globalEventBus.subscribe(
      SystemEvents.DREAM_SKIPPED,
      () => {
        events.push('dream:skipped');
      }
    );
    const failedSubscription = globalEventBus.subscribe(
      SystemEvents.DREAM_FAILED,
      () => {
        events.push('dream:failed');
      }
    );
    const completedSubscription = globalEventBus.subscribe(
      SystemEvents.DREAM_COMPLETED,
      () => {
        events.push('dream:completed');
      }
    );

    const getMemoryManagerSpy = spyOn(
      memoryManagerModule,
      'getMemoryManager'
    ).mockReturnValue({
      getAllMemories: async () => [],
      deleteMemory: async () => {},
      buildMemoryIndex: async () => {},
    } as never);
    const runMemoryDreamSpy = spyOn(
      memoryDreamModule,
      'runMemoryDream'
    ).mockResolvedValue({
      groupsProcessed: 0,
      originalCount: 0,
      refinedCount: 0,
      knowledgeSynced: 0,
      details: [],
    });
    const mirrorSpy = spyOn(
      dreamCycleDbModule,
      'mirrorCycleToDb'
    ).mockResolvedValue(undefined);
    const autoDreamSpy = spyOn(
      chronosModule,
      'executeAutoDream'
    ).mockResolvedValue(false);

    cleanup.push(
      () => skippedSubscription.unsubscribe(),
      () => failedSubscription.unsubscribe(),
      () => completedSubscription.unsubscribe(),
      () => getMemoryManagerSpy.mockRestore(),
      () => runMemoryDreamSpy.mockRestore(),
      () => mirrorSpy.mockRestore(),
      () => autoDreamSpy.mockRestore(),
      () => setLoopRunStoreForTest(previousLoopStore),
      () => setUserDataDirOverride(prevOverride),
      () => rmSync(dir, { recursive: true, force: true })
    );

    setUserDataDirOverride(dir);
    setLoopRunStoreForTest({
      record: async (input: LoopRunInput) => {
        loopRecords.push(input);
      },
    } as unknown as LoopRunStore);

    const cycle = new UnifiedDreamCycle(new DreamPersistence(), {
      maxAttempts: 1,
    });
    const record = await cycle.execute('manual');

    expect(record.status).toBe('skipped');
    expect(record.errors).toEqual([]);
    expect(events).toContain('dream:skipped');
    expect(events).not.toContain('dream:failed');
    expect(events).not.toContain('dream:completed');

    await Promise.resolve();
    expect(loopRecords).toHaveLength(1);
    expect(loopRecords[0]!.terminationReason).toBe('skipped');
  });
});
