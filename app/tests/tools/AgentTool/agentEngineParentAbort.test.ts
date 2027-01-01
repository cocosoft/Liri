/**
 * Issue #2809：AgentTool 引擎路径必须把父级 abort signal 透传给 SubAgentEngine，
 * 否则 ToolTimeoutWrapper 超时取消外层后子代理仍跑到自身 600s 超时。
 */
import { afterEach, describe, expect, test, spyOn } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
});

async function invokeEnginePath(parentController: AbortController): Promise<{
  capturedSignal?: AbortSignal;
}> {
  const tool = new AgentTool();
  const engine = tool.getEngine();
  let capturedSignal: AbortSignal | undefined;
  const execSpy = spyOn(engine, 'execute').mockImplementation(
    async (request: { signal?: AbortSignal }) => {
      capturedSignal = request.signal;
      return {
        output: 'ok',
        completed: true,
        tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      } as never;
    }
  );
  const poolSpy = spyOn(
    tool as unknown as {
      getInheritableToolPool: (options?: unknown) => unknown[];
    },
    'getInheritableToolPool'
  ).mockReturnValue([]);
  restores.push(
    () => execSpy.mockRestore(),
    () => poolSpy.mockRestore()
  );
  const context = {
    sessionId: 'sess-2809',
    abortController: parentController,
  } as unknown as ToolUseContext;
  await (
    tool as unknown as {
      runWithEngine: (...args: unknown[]) => Promise<unknown>;
    }
  ).runWithEngine(
    { description: 'd', prompt: 'p' },
    'agent-2809',
    'system prompt',
    false,
    undefined,
    null,
    [],
    context,
    false,
    [],
    []
  );
  return { capturedSignal };
}

describe('AgentTool 引擎路径父级取消透传（#2809）', () => {
  test('engine.execute 收到父级 abort signal，父超时 abort 后同步中止', async () => {
    const parent = new AbortController();
    const { capturedSignal } = await invokeEnginePath(parent);
    expect(capturedSignal).toBe(parent.signal);
    expect(capturedSignal?.aborted).toBe(false);
    parent.abort(new Error('tool execution timeout'));
    expect(capturedSignal?.aborted).toBe(true);
  });

  test('父级已 abort 时仍把 aborted signal 传给引擎', async () => {
    const parent = new AbortController();
    parent.abort(new Error('cancelled before run'));
    const { capturedSignal } = await invokeEnginePath(parent);
    expect(capturedSignal).toBe(parent.signal);
    expect(capturedSignal?.aborted).toBe(true);
  });
});
