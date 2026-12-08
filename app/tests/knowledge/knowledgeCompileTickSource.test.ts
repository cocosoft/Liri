/**
 * KnowledgeCompileScheduler × 统一 due 源（P3-1，2026-12-03）
 *
 * 锁定：周期检查不再自带 interval，而是登记到 `SchedulerTick`；
 * 由外部 `run()` 驱动，并按 `intervalMs` 门控；`stop()` 注销登记。
 */
import { afterAll, describe, it, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeCompileScheduler } from '@openliri/knowledge/KnowledgeCompileScheduler';
import type { CompileResult } from '@openliri/knowledge/KnowledgeCompiler';
import { SchedulerTick } from '@openliri/infra/system/schedulerTick';

const shadowDir = mkdtempSync(join(tmpdir(), 'knowledge-shadow-'));
const shadowFile = join(shadowDir, 'shadow.jsonl');

afterAll(() => {
  rmSync(shadowDir, { recursive: true, force: true });
});

const emptyResult: CompileResult = {
  compiled: 0,
  skipped: 0,
  errors: [],
  totalFound: 0,
  pagesCreated: 0,
  compiledFiles: [],
  compiledRaws: [],
};

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor 超时');
}

describe('KnowledgeCompileScheduler 统一 tick（P3-1）', () => {
  it('周期检查由 SchedulerTick 驱动且受 intervalMs 门控', async () => {
    const tick = new SchedulerTick();
    let calls = 0;
    const scheduler = new KnowledgeCompileScheduler(
      async () => {
        calls += 1;
        return emptyResult;
      },
      { intervalMs: 60_000, delayMs: 1, runOnStart: false },
      tick
    );

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);
    expect(tick.getStatus().listeners.map((l) => l.name)).toEqual([
      'knowledge:compile',
    ]);

    await tick.run(Date.now());
    expect(calls).toBe(0);

    await tick.run(Date.now() + 60_000);
    await waitFor(() => calls === 1);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    expect(tick.size).toBe(0);
  });

  it('影子模式：周期检查只记录不编译', async () => {
    process.env.LOOP_SHADOW = 'observe';
    process.env.LOOP_SHADOW_FILE = shadowFile;
    try {
      const tick = new SchedulerTick();
      let calls = 0;
      const scheduler = new KnowledgeCompileScheduler(
        async () => {
          calls += 1;
          return emptyResult;
        },
        { intervalMs: 60_000, delayMs: 1, runOnStart: false },
        tick
      );

      scheduler.start();
      await tick.run(Date.now() + 60_000);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(calls).toBe(0);
      const lines = readFileSync(shadowFile, 'utf8').trim().split('\n');
      expect(JSON.parse(lines[0]!)).toMatchObject({
        loopType: 'knowledge_compile',
        loopKey: 'knowledge-compile',
        triggerKind: 'schedule',
      });
      scheduler.stop();
    } finally {
      delete process.env.LOOP_SHADOW;
      delete process.env.LOOP_SHADOW_FILE;
    }
  });
});
