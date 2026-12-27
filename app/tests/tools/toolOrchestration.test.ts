import { describe, expect, it, spyOn } from 'bun:test';

import { ToolOrchestration } from '../../src/tools/services/ToolOrchestration';
import type { Tool, ToolCall, ToolContext } from '../../src/tools/types/Tool';

function makeTool(
  name: string,
  execute: () => Promise<{ content: string; success?: boolean }>
): Tool {
  return {
    name,
    description: 'orchestration test tool',
    params: [],
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
    execute,
  } as unknown as Tool;
}

function callOf(name: string): ToolCall {
  return { id: `call-${name}`, name, input: {} } as unknown as ToolCall;
}

describe('ToolOrchestration 超时与中止资源清理', () => {
  it('超时结算时移除 abort 监听器', async () => {
    const removeSpy = spyOn(AbortSignal.prototype, 'removeEventListener');
    try {
      const controller = new AbortController();
      const orchestration = new ToolOrchestration({ timeout: 10 });
      const tool = makeTool('never', () => new Promise(() => {}));

      const results = await orchestration.execute(
        [callOf('never')],
        new Map([[tool.name, tool]]),
        {} as ToolContext,
        controller.signal
      );

      expect(results[0].success).toBe(false);
      expect(String(results[0].content)).toContain('timeout');
      expect(removeSpy.mock.calls.some((call) => call[0] === 'abort')).toBe(
        true
      );
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('执行中 abort 返回中止结果并移除监听器', async () => {
    const removeSpy = spyOn(AbortSignal.prototype, 'removeEventListener');
    try {
      const controller = new AbortController();
      const orchestration = new ToolOrchestration({ timeout: 60_000 });
      let started = false;
      const tool = makeTool('hang', () => {
        started = true;
        return new Promise(() => {});
      });

      const pending = orchestration.execute(
        [callOf('hang')],
        new Map([[tool.name, tool]]),
        {} as ToolContext,
        controller.signal
      );
      controller.abort();
      const results = await pending;

      expect(started).toBe(true);
      expect(results[0].success).toBe(false);
      expect(String(results[0].content)).toContain('aborted');
      expect(removeSpy.mock.calls.some((call) => call[0] === 'abort')).toBe(
        true
      );
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('预先 abort 的 signal 不执行工具', async () => {
    const controller = new AbortController();
    controller.abort();
    const orchestration = new ToolOrchestration({ timeout: 60_000 });
    let calls = 0;
    const tool = makeTool('pre', async () => {
      calls += 1;
      return { content: 'ok', success: true };
    });

    const results = await orchestration.execute(
      [callOf('pre')],
      new Map([[tool.name, tool]]),
      {} as ToolContext,
      controller.signal
    );

    expect(calls).toBe(0);
    expect(results[0].success).toBe(false);
    expect(String(results[0].content)).toContain('aborted');
  });

  it('同步抛错也会清理监听器并返回失败结果', async () => {
    const removeSpy = spyOn(AbortSignal.prototype, 'removeEventListener');
    try {
      const controller = new AbortController();
      const orchestration = new ToolOrchestration({ timeout: 60_000 });
      const tool = makeTool('sync-throw', () => {
        throw new Error('sync boom');
      });

      const results = await orchestration.execute(
        [callOf('sync-throw')],
        new Map([[tool.name, tool]]),
        {} as ToolContext,
        controller.signal
      );

      expect(results[0].success).toBe(false);
      expect(String(results[0].content)).toContain('sync boom');
      expect(removeSpy.mock.calls.some((call) => call[0] === 'abort')).toBe(
        true
      );
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('成功路径返回成功并清理定时器与监听器', async () => {
    const clearSpy = spyOn(globalThis, 'clearTimeout');
    const removeSpy = spyOn(AbortSignal.prototype, 'removeEventListener');
    try {
      const controller = new AbortController();
      const orchestration = new ToolOrchestration({ timeout: 60_000 });
      const tool = makeTool('ok', async () => ({
        content: 'ok',
        success: true,
      }));

      const results = await orchestration.execute(
        [callOf('ok')],
        new Map([[tool.name, tool]]),
        {} as ToolContext,
        controller.signal
      );

      expect(results[0].data).toBe('ok');
      expect(clearSpy).toHaveBeenCalled();
      expect(removeSpy.mock.calls.some((call) => call[0] === 'abort')).toBe(
        true
      );
    } finally {
      clearSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it('未注册工具调用返回 Tool not found 而不是被丢弃', async () => {
    const orchestration = new ToolOrchestration({ timeout: 1000 });

    const results = await orchestration.execute(
      [callOf('not_registered')],
      new Map(),
      {} as ToolContext
    );

    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(false);
    expect(String(results[0].error ?? results[0].content)).toContain(
      'Tool not found: not_registered'
    );
  });

  it('已知工具与未注册工具混合时结果数量与顺序保持一致', async () => {
    const orchestration = new ToolOrchestration({ timeout: 1000 });
    const known = makeTool('known', async () => ({
      content: 'known-ok',
      success: true,
    }));

    const results = await orchestration.execute(
      [callOf('known'), callOf('missing')],
      new Map([[known.name, known]]),
      {} as ToolContext
    );

    expect(results).toHaveLength(2);
    expect(results[0].data).toBe('known-ok');
    expect(results[1].success).toBe(false);
    expect(String(results[1].error ?? results[1].content)).toContain(
      'Tool not found: missing'
    );
  });
});
