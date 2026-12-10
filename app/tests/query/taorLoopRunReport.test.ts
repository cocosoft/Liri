/**
 * TAOR 循环台账写入（P1-1，2026-12-03）
 *
 * `TAORLoop.run()` 在 finally 里调用本函数；这里锁定投影口径与「缺省开始时间」兜底。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { recordTaorLoopRun } from '@modules/query/taor/loopRunReport';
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

describe('recordTaorLoopRun', () => {
  it('写入 taor 类型 / system 触发 / 映射后的停止原因', async () => {
    installFakeStore();
    const startedAt = Date.now() - 200;

    recordTaorLoopRun('sess-taor', startedAt, 'max_turns');
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      loopType: 'taor',
      loopKey: 'sess-taor',
      sessionId: 'sess-taor',
      stopReason: 'loop_max_turns',
      // P1：原始原因随写入下传，供台账精确定 facet
      terminationReason: 'max_turns',
      triggerKind: 'system',
      startedAt,
    });
    // P4：原始原因由 record() 统一并入 metadata，写入器不再重复携带
    expect(records[0]).not.toHaveProperty('metadata');
  });

  it('带 roleId ⇒ 台账可按角色聚合（P1-1 补线）', async () => {
    installFakeStore();
    const startedAt = Date.now() - 100;

    recordTaorLoopRun('sess-taor-role', startedAt, 'completed', 'executor');
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      loopType: 'taor',
      loopKey: 'sess-taor-role',
      roleId: 'executor',
      stopReason: 'loop_completed',
    });
  });

  it('未传 roleId ⇒ 不写该字段（不臆造归属）', async () => {
    installFakeStore();

    recordTaorLoopRun('sess-taor-no-role', Date.now(), 'completed');
    await Promise.resolve();

    expect(records[0]).not.toHaveProperty('roleId');
  });

  it('开始时间缺失（0）⇒ 用当前时间兜底，不写 1970', async () => {
    installFakeStore();
    const before = Date.now();

    recordTaorLoopRun('sess-taor-0', 0, undefined);
    await Promise.resolve();

    expect(records[0]!.startedAt).toBeGreaterThanOrEqual(before);
    expect(records[0]!.stopReason).toBe('loop_unclassified');
  });
});
