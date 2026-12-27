import { describe, expect, it } from 'bun:test';

import { ToolExecutor } from '../../src/tools/ToolExecutor';

interface DeferredExecution {
  running: Promise<unknown>;
  waitStarted: () => Promise<void>;
  resolve: () => void;
}

function startDeferred(
  executor: ToolExecutor,
  name: string
): DeferredExecution {
  let resolveTool: ((value: unknown) => void) | undefined;
  const tool = {
    name,
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    getInfo: () => ({ name, description: '', params: [] }),
    execute: () =>
      new Promise((resolve) => {
        resolveTool = resolve;
      }),
  } as never;
  const context = {
    options: {},
    readFileState: {},
    getAppState: () => ({}),
    setAppState: () => {},
  } as never;

  const running = executor.execute(tool, { probe: 1 }, context);
  return {
    running,
    waitStarted: async () => {
      for (let i = 0; i < 100 && !resolveTool; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(resolveTool).toBeDefined();
    },
    resolve: () => {
      resolveTool?.({ success: true, data: 'ok', metadata: {} });
    },
  };
}

describe('ToolExecutor 并发运行状态', () => {
  it('并发执行中途先完成一个仍保持 isRunning=true', async () => {
    const executor = new ToolExecutor(undefined, undefined, false, false);
    const a = startDeferred(executor, 'ConcurrentA');
    const b = startDeferred(executor, 'ConcurrentB');

    try {
      await Promise.all([a.waitStarted(), b.waitStarted()]);
      expect(executor.getConcurrentExecutionCount()).toBe(2);
      expect(executor.getActiveExecutionIds()).toHaveLength(2);
      expect(executor.isRunning()).toBe(true);

      a.resolve();
      await a.running;
      expect(executor.getConcurrentExecutionCount()).toBe(1);
      expect(executor.isRunning()).toBe(true);
    } finally {
      a.resolve();
      b.resolve();
      await Promise.allSettled([a.running, b.running]);
    }

    expect(executor.getConcurrentExecutionCount()).toBe(0);
    expect(executor.isRunning()).toBe(false);
  });
});
