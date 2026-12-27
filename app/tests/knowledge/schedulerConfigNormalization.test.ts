/**
 * Issue #1679：KnowledgeCompileScheduler 配置归一。
 */
import { describe, expect, it } from 'bun:test';
import { KnowledgeCompileScheduler } from '@openliri/knowledge/KnowledgeCompileScheduler';
import type { CompileResult } from '@openliri/knowledge/KnowledgeCompiler';

const emptyResult: CompileResult = {
  compiled: 0,
  skipped: 0,
  errors: [],
  totalFound: 0,
  pagesCreated: 0,
  compiledFiles: [],
  compiledRaws: [],
};

function makeTick() {
  let captured: number | undefined;
  let unsubscribed = false;
  const tick = {
    register: (
      _name: string,
      _cb: () => void,
      opts: { minIntervalMs?: number }
    ) => {
      captured = opts?.minIntervalMs;
      return () => {
        unsubscribed = true;
      };
    },
  } as never;
  return {
    tick,
    getCaptured: () => captured,
    wasUnsubscribed: () => unsubscribed,
  };
}

describe('KnowledgeCompileScheduler 配置归一', () => {
  it('非法 intervalMs 回退默认；正常配置/stop 不回归', () => {
    const fn = async () => emptyResult;

    const a = makeTick();
    const sa = new KnowledgeCompileScheduler(
      fn,
      { intervalMs: Number.NaN, delayMs: -5, runOnStart: false },
      a.tick
    );
    sa.start();
    expect(a.getCaptured()).toBe(300000);
    sa.stop();
    expect(a.wasUnsubscribed()).toBe(true);

    const c = makeTick();
    const sc = new KnowledgeCompileScheduler(
      fn,
      { intervalMs: -1, runOnStart: false },
      c.tick
    );
    sc.start();
    expect(c.getCaptured()).toBe(300000);
    sc.stop();

    const d = makeTick();
    const sd = new KnowledgeCompileScheduler(
      fn,
      { intervalMs: 60000, runOnStart: false },
      d.tick
    );
    sd.start();
    expect(d.getCaptured()).toBe(60000);
    sd.stop();
  });
});
