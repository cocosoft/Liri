/**
 * Dream 循环台账（P1-1，2026-12-03）
 *
 * 锁定梦境周期结论 → 统一停止原因的映射（completed / skipped / partial / failed），
 * 以及写入行的触发来源与元数据。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  recordDreamCycleRun,
  stopReasonForDreamStatus,
} from '@modules/dream/dreamLoopReport';
import {
  setLoopRunStoreForTest,
  type LoopRunInput,
  type LoopRunStore,
} from '@openliri/infra/system/loopRuns';

const records: LoopRunInput[] = [];

function installFakeStore(): void {
  const fake = {
    record: async (input: LoopRunInput) => {
      records.push(input);
    },
  } as unknown as LoopRunStore;
  setLoopRunStoreForTest(fake);
}

afterEach(() => {
  records.length = 0;
  setLoopRunStoreForTest(null);
});

describe('stopReasonForDreamStatus', () => {
  it('completed ⇒ succeeded；skipped / partial ⇒ blocked（未完成非失败）；failed ⇒ error', () => {
    expect(stopReasonForDreamStatus('completed')).toBe('loop_completed');
    expect(stopReasonForDreamStatus('skipped')).toBe('loop_blocked');
    // 2026-12-11：与 facet 单一派生点对齐（旧实现自写 switch，把 partial 记成失败，
    // 而 record() 按 terminationReason 重算后又是 blocked ⇒ 同一事实两套判据）
    expect(stopReasonForDreamStatus('partial')).toBe('loop_blocked');
    expect(stopReasonForDreamStatus('failed')).toBe('loop_error');
  });
});

describe('recordDreamCycleRun', () => {
  it('manual 来源 ⇒ triggerKind=manual，并保留周期统计', async () => {
    installFakeStore();
    const startedAt = Date.now() - 1000;
    const endedAt = Date.now();

    recordDreamCycleRun({
      cycleId: 'dream_1',
      source: 'manual',
      status: 'completed',
      startedAt,
      endedAt,
      sessionsProcessed: 3,
      insights: 2,
      errors: 0,
    });
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      loopType: 'dream',
      loopKey: 'dream_1',
      stopReason: 'loop_completed',
      // P4：本地状态作为原始原因落库（供 facet 重算）
      terminationReason: 'completed',
      triggerKind: 'manual',
      startedAt,
      endedAt,
    });
    expect(records[0]!.metadata).toEqual({
      status: 'completed',
      sessionsProcessed: 3,
      insights: 2,
      errors: 0,
    });
  });

  it('cron / idle 来源按系统触发记录；失败状态如实落 error', async () => {
    installFakeStore();

    recordDreamCycleRun({
      cycleId: 'dream_2',
      source: 'cron',
      status: 'failed',
      startedAt: 1,
      endedAt: 2,
      sessionsProcessed: 0,
      insights: 0,
      errors: 1,
    });
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      stopReason: 'loop_error',
      terminationReason: 'failed',
      triggerKind: 'system',
    });
  });

  it('失败周期带 failureClass（与 cron / selfWake 同口径）', async () => {
    installFakeStore();

    recordDreamCycleRun({
      cycleId: 'dream_3',
      source: 'idle',
      status: 'failed',
      startedAt: 1,
      endedAt: 2,
      sessionsProcessed: 0,
      insights: 0,
      errors: 1,
      failureClass: 'permanent',
    });
    await Promise.resolve();

    expect(records[0]!.metadata).toMatchObject({ failureClass: 'permanent' });
  });
});
