import { describe, expect, it } from 'bun:test';

import { ToolExecutor } from '../../src/tools/ToolExecutor';

interface DeferredExecution {
  running: Promise<unknown>;
  waitStarted: () => Promise<void>;
  resolve: (value?: unknown) => void;
  toolName: string;
}

function makeDeferredExecution(executor: ToolExecutor): DeferredExecution {
  const toolName = `TrackingTool_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  let resolveTool: ((value: unknown) => void) | undefined;
  const tool = {
    name: toolName,
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => true,
    getInfo: () => ({ name: toolName, description: 'tracking', params: [] }),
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
    toolName,
    waitStarted: async () => {
      for (let i = 0; i < 100 && !resolveTool; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(resolveTool).toBeDefined();
    },
    resolve: (value = { success: true, data: 'ok', metadata: {} }) => {
      resolveTool?.(value);
    },
  };
}

describe('ToolExecutor 活跃执行追踪与执行日志', () => {
  it('执行期间登记活跃执行，完成后清理', async () => {
    const executor = new ToolExecutor(undefined, undefined, false, false);
    const execution = makeDeferredExecution(executor);
    try {
      await execution.waitStarted();

      expect(executor.getConcurrentExecutionCount()).toBe(1);
      const ids = executor.getActiveExecutionIds();
      expect(ids).toHaveLength(1);
      expect(ids[0]).toBeTruthy();
    } finally {
      execution.resolve();
      await execution.running;
    }

    expect(executor.getConcurrentExecutionCount()).toBe(0);
    expect(executor.getActiveExecutionIds()).toEqual([]);
  });

  it('cancelExecution 在无真实取消能力时返回 false 且保留活跃追踪', async () => {
    const executor = new ToolExecutor(undefined, undefined, false, false);
    const execution = makeDeferredExecution(executor);
    try {
      await execution.waitStarted();
      const id = executor.getActiveExecutionIds()[0];
      expect(id).toBeTruthy();
      if (!id) return;

      expect(await executor.cancelExecution(id)).toBe(false);
      expect(executor.getConcurrentExecutionCount()).toBe(1);
      expect(executor.getActiveExecutionIds()).toContain(id);
    } finally {
      execution.resolve();
      await execution.running;
    }
  });

  it('执行完成后可按 executionId 查询执行日志', async () => {
    const executor = new ToolExecutor(undefined, undefined, false, false);
    const execution = makeDeferredExecution(executor);
    let executionId = '';
    try {
      await execution.waitStarted();
      executionId = executor.getActiveExecutionIds()[0] ?? '';
      expect(executionId).toBeTruthy();
    } finally {
      execution.resolve();
      await execution.running;
    }

    const logs = executor.getExecutionLogs(executionId);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]?.message).toContain(execution.toolName);
  });
});
