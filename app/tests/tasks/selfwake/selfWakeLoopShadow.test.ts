/**
 * SelfWake 影子模式（P3-3，2026-12-03）
 *
 * 锁定：`LOOP_SHADOW=observe` 时 `fire()` 只写影子台账并把条目收口为 `fired`，
 * 不调用续跑执行器（避免下次 tick 重扫）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

afterAll(() => {
  setSelfWakeResumeHandler(null);
  if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = prevDataDir;
  if (prevMode === undefined) delete process.env.LOOP_SHADOW;
  else process.env.LOOP_SHADOW = prevMode;
  if (prevFile === undefined) delete process.env.LOOP_SHADOW_FILE;
  else process.env.LOOP_SHADOW_FILE = prevFile;
  rmSync(testDir, { recursive: true, force: true });
});

describe('SelfWake 影子模式（P3-3）', () => {
  it('fire 只记录不续跑，条目收口为 fired', async () => {
    const store = new WakeStore();
    const svc = new SelfWakeService(store, 3_600_000);
    const sessionId = `sess-shadow-${randomUUID()}`;
    const now = Date.now();
    await store.save(sessionId, [
      {
        id: 'wake-shadow',
        kind: 'timer',
        status: 'pending',
        sessionId,
        taskId: 'goal-startup:shadow',
        createdAt: now - 1000,
        triggerAt: now - 1,
      },
    ]);

    let resumed = 0;
    setSelfWakeResumeHandler(async () => {
      resumed += 1;
      return { ok: true };
    });

    await svc.fire('wake-shadow');

    expect(resumed).toBe(0);
    const entries = await store.load(sessionId);
    expect(entries[0]?.status).toBe('fired');

    const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      loopType: 'selfwake',
      loopKey: 'wake-shadow',
      sessionId,
      triggerKind: 'self_wake',
      detail: { kind: 'timer' },
    });
  });
});
