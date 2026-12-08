/**
 * KnowledgeCompile 循环台账（P1-1，2026-12-03）
 *
 * 锁定：定时/文件变更触发的编译每次收尾都写一行 `loop_runs`（成功 / 失败同口径），
 * 失败带统一分类（`failureClass`）。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { KnowledgeCompileScheduler } from '@openliri/knowledge/KnowledgeCompileScheduler';
import type { CompileResult } from '@openliri/knowledge/KnowledgeCompiler';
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

const schedulers: KnowledgeCompileScheduler[] = [];

function makeScheduler(
  compileFn: (force?: boolean) => Promise<CompileResult>
): KnowledgeCompileScheduler {
  const scheduler = new KnowledgeCompileScheduler(compileFn, {
    intervalMs: 60_000,
    delayMs: 1,
    runOnStart: false,
  });
  schedulers.push(scheduler);
  return scheduler;
}

afterEach(() => {
  for (const scheduler of schedulers.splice(0)) {
    scheduler.stop();
  }
  records.length = 0;
  setLoopRunStoreForTest(null);
});

describe('KnowledgeCompileScheduler → loop_runs', () => {
  it('编译成功 ⇒ loop_completed（含统计元数据）', async () => {
    installFakeStore();
    const scheduler = makeScheduler(async () => ({
      compiled: 2,
      skipped: 1,
      errors: [],
      totalFound: 3,
      pagesCreated: 2,
      compiledFiles: ['a.md', 'b.md'],
      compiledRaws: ['raw-a', 'raw-b'],
    }));
    scheduler.start();

    scheduler.notifyFileChanged();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'knowledge_compile',
      loopKey: 'knowledge-compile',
      stopReason: 'loop_completed',
      triggerKind: 'schedule',
    });
    expect(records[0]!.metadata).toMatchObject({
      compiled: 2,
      skipped: 1,
      totalFound: 3,
      errors: 0,
    });
  });

  it('编译抛错 ⇒ loop_error + failureClass', async () => {
    installFakeStore();
    const scheduler = makeScheduler(async () => {
      throw new Error('permission denied');
    });
    scheduler.start();

    scheduler.notifyFileChanged();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      loopType: 'knowledge_compile',
      stopReason: 'loop_error',
      triggerKind: 'schedule',
    });
    expect(records[0]!.metadata).toMatchObject({
      failureClass: 'permanent',
      error: 'permission denied',
    });
  });
});
