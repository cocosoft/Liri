/**
 * PDCA 生命周期 → 循环台账（P1-1，2026-12-03）
 *
 * 锁定 `recordPdcaLifecycle` 的三件事：
 * ① 生命周期事件仍走唯一入口（roleId 由 PDCA 阶段派生）；
 * ② **仅 finalized** 落 `loop_runs`（中间态不写台账）；
 * ③ 终态原因缺省按 status 派生，显式传入时以显式值为准。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { LifecycleTracker } from '@modules/tasks/LifecycleTracker';
import { recordPdcaLifecycle } from '@modules/tasks/lro/pdcaLifecycle';
import { TaskStatus } from '@modules/tasks/types';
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

describe('recordPdcaLifecycle', () => {
  it('内层 PDCA 可带外层 loop_key（P3 父子关联），未传则不写', async () => {
    installFakeStore();
    recordPdcaLifecycle({
      taskId: 'stage-1:requirement',
      lifecycle: new LifecycleTracker(),
      phase: 'finalized',
      status: TaskStatus.COMPLETED,
      pdcaPhase: 'execute',
      parentLoopKey: 'stage-1',
      startedAt: Date.now(),
    });
    recordPdcaLifecycle({
      taskId: 'plan-1',
      lifecycle: new LifecycleTracker(),
      phase: 'finalized',
      status: TaskStatus.COMPLETED,
      pdcaPhase: 'execute',
      startedAt: Date.now(),
    });
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      loopKey: 'stage-1:requirement',
      parentLoopKey: 'stage-1',
    });
    expect(records[1]).not.toHaveProperty('parentLoopKey');
  });

  it('finalized + completed ⇒ 落 loop_runs，角色由 PDCA 阶段派生', async () => {
    installFakeStore();
    const lifecycle = new LifecycleTracker();
    const startedAt = Date.now() - 1000;

    recordPdcaLifecycle({
      taskId: 'task-1',
      lifecycle,
      phase: 'finalized',
      status: TaskStatus.COMPLETED,
      pdcaPhase: 'execute',
      sessionId: 'sess-1',
      policyVersion: 'policy-v2',
      startedAt,
    });
    await Promise.resolve();

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'pdca',
      loopKey: 'task-1',
      sessionId: 'sess-1',
      roleId: 'executor',
      stopReason: 'loop_completed',
      triggerKind: 'pdca',
      policyVersion: 'policy-v2',
      startedAt,
    });
    // 生命周期事件同样带角色归因（同一派生点）
    const history = lifecycle.getHistory();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      phase: 'finalized',
      status: TaskStatus.COMPLETED,
      roleId: 'executor',
    });
  });

  it('finalized + failed 且无显式原因 ⇒ loop_error', async () => {
    installFakeStore();
    const lifecycle = new LifecycleTracker();

    recordPdcaLifecycle({
      taskId: 'task-2',
      lifecycle,
      phase: 'finalized',
      status: TaskStatus.FAILED,
      pdcaPhase: 'review',
      startedAt: Date.now(),
    });
    await Promise.resolve();

    expect(records[0]).toMatchObject({
      roleId: 'reviewer',
      stopReason: 'loop_error',
    });
  });

  it('显式 stopReason 优先于 status 派生（中止如实记 aborted）', async () => {
    installFakeStore();
    const lifecycle = new LifecycleTracker();

    recordPdcaLifecycle({
      taskId: 'task-3',
      lifecycle,
      phase: 'finalized',
      status: TaskStatus.FAILED,
      pdcaPhase: 'plan',
      stopReason: 'loop_aborted',
      startedAt: Date.now(),
    });
    await Promise.resolve();

    expect(records[0]!.stopReason).toBe('loop_aborted');
    expect(records[0]!.roleId).toBe('planner');
  });

  it('非 finalized 只记生命周期，不落台账', async () => {
    installFakeStore();
    const lifecycle = new LifecycleTracker();

    recordPdcaLifecycle({
      taskId: 'task-4',
      lifecycle,
      phase: 'progress',
      status: TaskStatus.RUNNING,
      detail: 'step 2/5',
      pdcaPhase: 'review',
      startedAt: Date.now(),
    });
    await Promise.resolve();

    expect(records).toHaveLength(0);
    expect(lifecycle.getHistory()).toHaveLength(1);
    expect(lifecycle.getHistory()[0]!.roleId).toBe('reviewer');
  });

  it('created 阶段不派生角色（尚无 PDCA 阶段语义）', async () => {
    installFakeStore();
    const lifecycle = new LifecycleTracker();

    recordPdcaLifecycle({
      taskId: 'task-5',
      lifecycle,
      phase: 'created',
      status: TaskStatus.PENDING,
      pdcaPhase: 'plan',
      startedAt: Date.now(),
    });
    await Promise.resolve();

    expect(records).toHaveLength(0);
    expect(lifecycle.getHistory()[0]!.roleId).toBeUndefined();
  });
});
