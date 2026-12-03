/**
 * SelfWake 影子模式（P3-3，2026-12-03）
 *
 * 锁定：`LOOP_SHADOW=observe` 时 `fire()` 只写影子台账并把条目收口为 `fired`，
 * 不调用续跑执行器（避免下次 tick 重扫）；
 * 启动续跑类唤醒（`plan-startup:` / `goal-startup:`）归因到真正被抑制的循环。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// 隔离数据目录与影子台账（必须在动态 import 之前设置）
const testDir = mkdtempSync(join(tmpdir(), 'selfwake-shadow-'));
const shadowFile = join(testDir, 'shadow.jsonl');
const prevDataDir = process.env.LIRI_DATA_DIR;
const prevMode = process.env.LOOP_SHADOW;
const prevFile = process.env.LOOP_SHADOW_FILE;
process.env.LIRI_DATA_DIR = testDir;
process.env.LOOP_SHADOW = 'observe';
process.env.LOOP_SHADOW_FILE = shadowFile;

const { WakeStore } = await import('../../../src/tasks/selfwake/WakeStore');
const { SelfWakeService, setSelfWakeResumeHandler } =
  await import('../../../src/tasks/selfwake/SelfWakeService');

let resumed = 0;

beforeEach(() => {
  resumed = 0;
  writeFileSync(shadowFile, '');
  setSelfWakeResumeHandler(async () => {
    resumed += 1;
    return { ok: true };
  });
});

afterEach(() => {
  setSelfWakeResumeHandler(null);
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  if (prevFile === undefined) delete process.env.LOOP_SHADOW_FILE;
  else process.env.LOOP_SHADOW_FILE = prevFile;
  rmSync(testDir, { recursive: true, force: true });
});

/** 登记一条到期唤醒 → fire → 返回台账最后一行 */
async function fireAndReadShadow(
  wakeId: string,
  taskId: string
): Promise<Record<string, unknown>> {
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

  expect(resumed).toBe(0);
  expect((await store.load(sessionId))[0]?.status).toBe('fired');

  const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe('SelfWake 影子模式（P3-3）', () => {
  it('普通唤醒：只记录不续跑，归因 selfwake', async () => {
    const row = await fireAndReadShadow('wake-shadow', 'plain-task');
    expect(row).toMatchObject({
      loopType: 'selfwake',
      loopKey: 'wake-shadow',
      triggerKind: 'self_wake',
      detail: { kind: 'timer', taskId: 'plain-task' },
    });
  });

  it('plan-startup 唤醒：归因 pdca（planId 作 loopKey）', async () => {
    const row = await fireAndReadShadow(
      'wake-plan',
      'plan-startup:plan-1:1730000000000'
    );
    expect(row).toMatchObject({
      loopType: 'pdca',
      loopKey: 'plan-1',
      triggerKind: 'system',
    });
  });

  it('goal-startup 唤醒：归因 goal（goalId 作 loopKey）', async () => {
    const row = await fireAndReadShadow(
      'wake-goal',
      'goal-startup:goal-1:1730000000000'
    );
    expect(row).toMatchObject({
      loopType: 'goal',
      loopKey: 'goal-1',
      triggerKind: 'goal',
    });
  });
});
