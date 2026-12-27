import { describe, expect, it } from 'bun:test';

import { InterruptibleToolExecutor } from '../../src/tools/services/InterruptibleToolExecutor';

const toolCalls = [{ id: 'c1', name: 'slow', input: {} }] as never;
const context = {} as never;

function makeExecutor(timeout: number): InterruptibleToolExecutor {
  const slowTool = {
    name: 'slow',
    execute: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { content: 'done' };
    },
  } as never;
  return new InterruptibleToolExecutor({
    toolRegistry: new Map([['slow', slowTool]]),
    enableBudgetControl: false,
    maxConcurrency: 1,
    timeout,
    maxRetries: 0,
    enableInterruption: false,
  });
}

describe('InterruptibleToolExecutor.updateConfig 配置同步', () => {
  it('updateConfig 更新 timeout 后立即生效', async () => {
    const executor = makeExecutor(1000);
    executor.updateConfig({ timeout: 10 });

    const [result] = await executor.executeTools(toolCalls, context);
    expect(result?.error ?? '').toContain('Tool execution timeout');
  });

  it('未调用 updateConfig 时保持原 timeout 正常完成', async () => {
    const executor = makeExecutor(1000);

    const [result] = await executor.executeTools(toolCalls, context);
    expect(result?.error).toBeUndefined();
    expect(result?.data).toBe('done');
  });

  it('执行状态语义保持不变', async () => {
    const executor = makeExecutor(1000);

    expect(executor.getState().isExecuting).toBe(false);
    expect(executor.canExecute()).toBe(true);

    await executor.executeTools(toolCalls, context);

    const state = executor.getState();
    expect(state.isExecuting).toBe(false);
    expect(state.currentToolCalls).toEqual([]);
    expect(executor.canExecute()).toBe(true);
  });
});
