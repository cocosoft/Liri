import { describe, expect, it } from 'bun:test';
import {
  MemoryAgeManager,
  type ArchiveCandidate,
} from '@openliri/infra/memory/utils/MemoryAgeManager';

type CheckableManager = {
  checkAndArchive(): Promise<void>;
  scheduleNextArchive(): void;
};

function makeManager(overrides: {
  archiveHour: number;
  getMemories?: () => Promise<Array<{ id: string; createdAt: number }>>;
  onArchive?: (candidates: ArchiveCandidate[]) => Promise<void>;
}): MemoryAgeManager {
  return new MemoryAgeManager({
    autoArchive: {
      enabled: true,
      checkIntervalMs: 60_000,
      archiveHour: overrides.archiveHour,
      maxArchiveBatch: 10,
      getMemories: overrides.getMemories,
      onArchive: overrides.onArchive,
    },
  });
}

describe('MemoryAgeManager 自动归档调度（#98）', () => {
  it('非归档窗口只调度一次下一次检查（不会提前 return + finally 双调度）', async () => {
    const nowHour = new Date().getHours();
    const manager = makeManager({ archiveHour: (nowHour + 12) % 24 });
    let scheduleCalls = 0;
    (manager as unknown as CheckableManager).scheduleNextArchive = () => {
      scheduleCalls += 1;
    };

    await (manager as unknown as CheckableManager).checkAndArchive();
    expect(scheduleCalls).toBe(1);
  });

  it('归档窗口内读取注入的记忆来源并调用归档回调，随后只调度一次', async () => {
    const nowHour = new Date().getHours();
    const staleCreatedAt = Date.now() - 100 * 24 * 60 * 60 * 1000;
    let getCalls = 0;
    const archived: ArchiveCandidate[] = [];
    const manager = makeManager({
      archiveHour: nowHour,
      getMemories: async () => {
        getCalls += 1;
        return [{ id: 'stale-1', createdAt: staleCreatedAt }];
      },
      onArchive: async (candidates) => {
        archived.push(...candidates);
      },
    });
    let scheduleCalls = 0;
    (manager as unknown as CheckableManager).scheduleNextArchive = () => {
      scheduleCalls += 1;
    };

    await (manager as unknown as CheckableManager).checkAndArchive();

    expect(getCalls).toBe(1);
    expect(archived.map((c) => c.memoryId)).toEqual(['stale-1']);
    expect(scheduleCalls).toBe(1);
  });

  it('未提供记忆来源时不把无候选当作已归档成功', async () => {
    const nowHour = new Date().getHours();
    let onArchiveCalls = 0;
    const manager = makeManager({
      archiveHour: nowHour,
      onArchive: async () => {
        onArchiveCalls += 1;
      },
    });
    (manager as unknown as CheckableManager).scheduleNextArchive = () => {};

    await (manager as unknown as CheckableManager).checkAndArchive();
    expect(onArchiveCalls).toBe(0);
    expect(manager.getLastArchiveTime()).toBe(0);
  });
});
