// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * `resolvePendingWake` 契约测试（等待态可见性，2026-09-27）
 *
 * Spec：`.trae/specs/wait-state-visibility.md` §3.1(b) —— `GET /v1/sessions/{id}/streaming`
 * 的 `pendingWake` 字段。断言的是**字段构造语义**（有/无、取最早、只算待触发），
 * 不 mock 任何模块（避免 `mock.module` 的进程级污染，见台账 2026-09-27 条目）。
 *
 * 数据源用**真实** `WakeStore`（`LIRI_DATA_DIR` 指向临时目录）+ 真实 `SelfWakeService`。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// 隔离数据目录，避免污染真实数据（须在导入 WakeStore 前设置；2026-11-06 改用契约键）
const testDataDir = join(tmpdir(), `liri-pending-wake-${randomUUID()}.d`);
/** 原值备份：**必须**在 afterAll 恢复（见下） */
const prevDataDir = process.env.LIRI_DATA_DIR;
process.env.LIRI_DATA_DIR = testDataDir;

const { createCg3Services, getCg3SelfWakeService } =
  await import('../../src/tasks/Cg3Bootstrap');
const { setSelfWakeResumeHandler } =
  await import('../../src/tasks/selfwake/SelfWakeService');
const { resolvePendingWake } =
  await import('../../src/infrastructure/http/handlers/sessionWaitFields');
// P1-2 切片 16：getTaskOpsPort 经组合根门面 fail-closed ⇒ 装配最小依赖
const { setCoreApiAppDeps } = await import('../../src/runtime/api/CoreAPIImpl');
const { createTaskOpsFacade } = await import(
  '../../src/entrypoints/coreApiAppDepsFacades'
);
const { minimalCoreApiAppDeps } = await import('../helpers/coreApiAppDeps');
setCoreApiAppDeps(minimalCoreApiAppDeps({ taskOps: createTaskOpsFacade() }));

describe('resolvePendingWake（会话待触发唤醒只读字段）', () => {
  beforeAll(() => {
    mkdirSync(testDataDir, { recursive: true });
    // tickInterval=1 ⇒ 所有时长都走"长时"路径，不创建 setTimeout（避免悬挂句柄）
    createCg3Services({ cronTickIntervalMs: 1 });
  });

  afterAll(() => {
    try {
      if (existsSync(testDataDir)) {
        rmSync(testDataDir, { recursive: true, force: true });
      }
    } catch {
      /* best-effort */
    }
    // **必须恢复 env**：bun 全量测试在**同一进程**内跑所有文件 ⇒ 模块级改 `LIRI_DATA_DIR`
    // 会**泄漏给后续文件**。实测（2026-09-27 CI）：泄漏使 `tests/config/ConfigLayersService.test.ts`
    // 的层级配置里多出 `data_dir: /tmp/liri-pending-wake-*` ⇒ Test Suite (ubuntu-latest) 转红。
    // `cg3DataDir()` / `resolveDataDir()` 都是**调用时**读 env，故恢复后即彻底生效。
    if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevDataDir;
  });

  it('无待触发记录 ⇒ undefined（不造默认值）', async () => {
    expect(await resolvePendingWake('no-such-session')).toBeUndefined();
  });

  it('sleep_for 待触发 ⇒ 返回 kind=timer + 真实 triggerAt', async () => {
    const selfWake = getCg3SelfWakeService();
    expect(selfWake).not.toBeNull();
    const sessionId = 'pending-wake-single';
    const before = Date.now();

    await selfWake!.sleepFor(sessionId, 'task-1', 60);

    const field = await resolvePendingWake(sessionId);
    expect(field).toBeDefined();
    expect(field!.kind).toBe('timer');
    // 真实测量值：now + 60s（留 ±10s 余量，不改口径）
    expect(field!.triggerAt).toBeGreaterThan(before + 50_000);
    expect(field!.triggerAt).toBeLessThan(Date.now() + 70_000);
    expect(field!.createdAt).toBeGreaterThanOrEqual(before);
  });

  it('多条待触发 ⇒ 取 triggerAt 最早的一条', async () => {
    const selfWake = getCg3SelfWakeService();
    const sessionId = 'pending-wake-multi';

    await selfWake!.sleepFor(sessionId, 'task-1', 600);
    await selfWake!.sleepFor(sessionId, 'task-1', 60);

    const field = await resolvePendingWake(sessionId);
    // 最早那条 = 60s 那条（600s 那条的 triggerAt 在 10 分钟之后）
    expect(field!.triggerAt).toBeLessThan(Date.now() + 70_000);
  });

  it('无 triggerAt 的等待（wake_on_job）⇒ 省略 triggerAt，只给 kind', async () => {
    const selfWake = getCg3SelfWakeService();
    const sessionId = 'pending-wake-job';

    await selfWake!.wakeOnJob(sessionId, 'task-1', 'job-1');

    const field = await resolvePendingWake(sessionId);
    expect(field).toBeDefined();
    expect(field!.kind).toBe('completion');
    expect(field!.triggerAt).toBeUndefined(); // 不伪造剩余时间
  });

  it('仅已 fired 的记录 ⇒ undefined（只算待触发）', async () => {
    const selfWake = getCg3SelfWakeService();
    const sessionId = 'pending-wake-fired';

    const entry = await selfWake!.sleepFor(sessionId, 'task-1', 60);
    // 批次 2 / A3：`fired` 只在续跑成功后写 ⇒ 这里装配一个成功执行器制造终态
    setSelfWakeResumeHandler(async () => ({ ok: true }));
    try {
      await selfWake!.fire(entry.id);
    } finally {
      setSelfWakeResumeHandler(null);
    }

    expect(await resolvePendingWake(sessionId)).toBeUndefined();
  });
});
