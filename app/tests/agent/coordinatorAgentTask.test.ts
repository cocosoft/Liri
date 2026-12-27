/**
 * Coordinator Agent 任务执行契约（issue #135 / #136）
 *
 * 使用注入的 fake AgentTool 端口，验证 Coordinator 与 AgentTool 之间的参数/取消关联，
 * 不启动真实模型或工具。
 */
import { describe, expect, test } from 'bun:test';
import { Coordinator } from '@openliri/service/runtime/coordinator';
import type { IAgentToolPort } from '@openliri/kernel/spi';

type ToolResult = {
  status?: string;
  data?: unknown;
  output?: string;
  metadata?: { totalTokens?: number; toolUses?: number };
  executionTime?: number;
};

function makeTool(options?: {
  execute?: (input: Record<string, unknown>) => Promise<ToolResult>;
}): {
  tool: IAgentToolPort;
  executed: Array<Record<string, unknown>>;
  stopped: string[];
} {
  const executed: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const activeRuns = new Set<string>();
  const tool: IAgentToolPort = {
    stopAgent: (taskId: string) => {
      stopped.push(taskId);
      return activeRuns.delete(taskId);
    },
    execute: async (input) => {
      executed.push(input as Record<string, unknown>);
      // 模拟 AgentTool：runId 是台账/引擎中的实际 run id；未显式传入则由内部生成。
      const runId =
        typeof input.runId === 'string' && input.runId.trim()
          ? input.runId.trim()
          : `generated-${executed.length}`;
      activeRuns.add(runId);
      try {
        if (options?.execute) {
          return await options.execute(input as Record<string, unknown>);
        }
        return {
          status: 'success',
          data: 'done',
          output: 'done',
          metadata: { totalTokens: 5, toolUses: 1 },
          executionTime: 1,
        };
      } finally {
        activeRuns.delete(runId);
      }
    },
  };
  return { tool, executed, stopped };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 500
): Promise<void> {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) {
    await sleep(2);
  }
}

describe('Coordinator 执行参数与 runId 关联（issue #135/#136）', () => {
  test('向 AgentTool 传入 model 与 subagent_type', async () => {
    const fake = makeTool();
    const coordinator = new Coordinator({ checkIntervalMs: 1 }, fake.tool);
    const taskId = coordinator.addTask({
      description: '巡检',
      prompt: '执行巡检',
      subagentType: 'general',
      model: 'deepseek-v4-pro',
    });

    const { results } = await coordinator.executeAll();

    expect(fake.executed).toHaveLength(1);
    expect(fake.executed[0]).toMatchObject({
      description: '巡检',
      prompt: '执行巡检',
      subagent_type: 'general',
      model: 'deepseek-v4-pro',
    });
    expect(results.find((r) => r.id === taskId)?.status).toBe('completed');
  });

  test('运行中任务可取消：runId 与 taskId 关联，后续返回不覆盖 stopped', async () => {
    const control = deferred<ToolResult>();
    const fake = makeTool({ execute: async () => await control.promise });
    const coordinator = new Coordinator({ checkIntervalMs: 1 }, fake.tool);
    const taskId = coordinator.addTask({
      description: '长任务',
      prompt: '慢慢跑',
    });

    const run = coordinator.executeAll();
    await waitFor(() => fake.executed.length === 1);
    expect(fake.executed[0]?.runId).toBe(taskId);
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('running');

    expect(coordinator.stopTask(taskId)).toBe(true);
    expect(fake.stopped).toEqual([taskId]);
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('stopped');
    expect(Number.isFinite(coordinator.getTaskStatus(taskId)?.endTime)).toBe(
      true
    );

    // 取消后底层执行才返回成功：不得把 stopped 覆盖成 completed。
    control.resolve({ status: 'success', output: 'late' });
    await run;
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('stopped');
  });

  test('pending 任务取消记录 endTime 且不再执行', async () => {
    const fake = makeTool();
    const coordinator = new Coordinator({ checkIntervalMs: 1 }, fake.tool);
    const taskId = coordinator.addTask({
      description: '排队任务',
      prompt: 'p',
    });

    expect(coordinator.stopTask(taskId)).toBe(true);
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('stopped');
    expect(Number.isFinite(coordinator.getTaskStatus(taskId)?.endTime)).toBe(
      true
    );

    await coordinator.executeAll();
    expect(fake.executed).toHaveLength(0);
  });

  test('超时主动中止底层 run，且晚到返回不覆盖 timed_out', async () => {
    const control = deferred<ToolResult>();
    const fake = makeTool({ execute: async () => await control.promise });
    const coordinator = new Coordinator(
      { checkIntervalMs: 1, timeoutMs: 15 },
      fake.tool
    );
    const taskId = coordinator.addTask({
      description: '超时任务',
      prompt: 'p',
    });

    await coordinator.executeAll();
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('timed_out');
    expect(fake.stopped).toContain(taskId);

    control.resolve({ status: 'success', output: 'too late' });
    await sleep(10);
    expect(coordinator.getTaskStatus(taskId)?.status).toBe('timed_out');
  });
});
