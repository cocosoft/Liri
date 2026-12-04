/**
 * SelfWake 终态台账归因（P1-1 补线，2026-12-04）
 *
 * 锁定：非影子模式下，`plan-startup:` / `goal-startup:` 唤醒按**真实下游循环**
 * 写 `loop_runs`（pdca / goal），而不是一律记成 selfwake —— 否则按 `loopType`
 * 聚合成功率时，PDCA 与目标续接会被并入自唤醒。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  LoopRunInput,
  LoopRunStore,
} from '@openliri/infra/system/loopRuns';

// 隔离数据目录；确保非影子模式（必须在动态 import 之前设置）
const testDir = mkdtempSync(join(tmpdir(), 'selfwake-looprun-'));
const prevDataDir = process.env.LIRI_DATA_DIR;
const prevMode = process.env.LOOP_SHADOW;
process.env.LIRI_DATA_DIR = testDir;
delete process.env.LOOP_SHADOW;

const { WakeStore } = await import('../../../src/tasks/selfwake/WakeStore');
const { SelfWakeService, setSelfWakeResumeHandler } =
  await import('../../../src/tasks/selfwake/SelfWakeService');
const { setLoopRunStoreForTest } =
  await import('@openliri/infra/system/loopRuns');

const loopRecords: LoopRunInput[] = [];

beforeAll(() => {
  setLoopRunStoreForTest({
    record: async (input: LoopRunInput) => {
      loopRecords.push(input);
    },
  } as unknown as LoopRunStore);
  setSelfWakeResumeHandler(async () => ({ ok: true }));
});

afterEach(() => {
  loopRecords.length = 0;
});

afterAll(() => {
  setLoopRunStoreForTest(null);
  setSelfWakeResumeHandler(null);
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  rmSync(testDir, { recursive: true, force: true });
});

/** 登记一条到期唤醒并 fire（执行器已装配，非影子模式） */
async function fireWake(wakeId: string, taskId: string): Promise<void> {
  const store = new WakeStore();
  const svc = new SelfWakeService(store, 3_600_000);
  const sessionId = `sess-${wakeId}-${randomUUID()}`;
  const now = Date.now();
  await store.save(sessionId, [
    {
      id: wakeId,
      kind: 'timer',
      status: 'pending',
      sessionId,
      taskId,
      createdAt: now - 1000,
      triggerAt: now - 1,
    },
  ]);

  await svc.fire(wakeId);
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('SelfWake 终态台账归因（P1-1 补线）', () => {
  it('plan-startup 唤醒 ⇒ loop_runs 记 pdca / system', async () => {
    await fireWake('wake-plan', 'plan-startup:plan-1:1730000000000');
    expect(loopRecords[0]).toMatchObject({
      loopType: 'pdca',
      loopKey: 'plan-1',
      stopReason: 'loop_completed',
      triggerKind: 'system',
    });
  });

  it('goal-startup 唤醒 ⇒ loop_runs 记 goal / goal', async () => {
    await fireWake('wake-goal', 'goal-startup:goal-1:1730000000000');
    expect(loopRecords[0]).toMatchObject({
      loopType: 'goal',
      loopKey: 'goal-1',
      stopReason: 'loop_completed',
      triggerKind: 'goal',
    });
  });

  it('普通唤醒 ⇒ 仍记 selfwake', async () => {
    await fireWake('wake-plain', 'plain-task');
    expect(loopRecords[0]).toMatchObject({
      loopType: 'selfwake',
      loopKey: 'wake-plain',
      stopReason: 'loop_completed',
      triggerKind: 'self_wake',
    });
  });
});
