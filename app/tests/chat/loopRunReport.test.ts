/**
 * ReAct 循环台账写入（P1-1，2026-12-03）
 *
 * 锁定 `recordReactLoopRun` 的**投影口径**：一次运行结束写一行 `loop_runs`，
 * 循环类型 / 触发来源 / 停止原因 / 元数据都来自同一入口，不在调用点各写一套。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { recordReactLoopRun } from '@modules/chat/loopRunReport';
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

describe('recordReactLoopRun', () => {
  it('写入循环类型 / 会话键 / 触发来源 / 停止原因与元数据', async () => {
    installFakeStore();
    const startedAt = Date.now() - 500;

    recordReactLoopRun({
      sessionId: 'sess-react',
      startedAt,
      reason: 'completed',
      iteration: 3,
    });
    await Promise.resolve();

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'react',
      loopKey: 'sess-react',
      sessionId: 'sess-react',
      stopReason: 'loop_completed',
      // P1：原始原因随写入下传，供台账精确定 facet
      terminationReason: 'completed',
      triggerKind: 'chat',
      startedAt,
    });
    expect(records[0]!.endedAt).toBeGreaterThanOrEqual(startedAt);
    expect(records[0]!.metadata).toEqual({
      terminationReason: 'completed',
      iteration: 3,
    });
  });

  it('终止原因为空 ⇒ 记为未分类（不谎报完成，也不冒充已知失败）', async () => {
    installFakeStore();

    recordReactLoopRun({
      sessionId: 'sess-react-empty',
      startedAt: Date.now(),
      reason: undefined,
      iteration: 0,
    });
    await Promise.resolve();

    // P1：未知原因显式落 loop_unclassified（可聚合计数），不再塌陷为 loop_error
    expect(records[0]!.stopReason).toBe('loop_unclassified');
    expect(records[0]).not.toHaveProperty('terminationReason');
    expect(records[0]!.metadata).toEqual({
      terminationReason: null,
      iteration: 0,
    });
  });
});
