/**
 * Coordinator Agent 任务执行契约（issue #135 / #136）
 *
 * 使用注入的 fake AgentTool 端口，验证 Coordinator 与 AgentTool 之间的参数/取消关联，
 * 不启动真实模型或工具。
 */
import { describe, expect, test } from 'bun:test';
import { Coordinator } from '@openliri/service/runtime/coordinator';
import type { IAgentToolPort } from '@openliri/kernel/spi';

function makeTool(options?: {
  execute?: (input: Record<string, unknown>) => Promise<{
    status?: string;
    data?: unknown;
    output?: string;
    metadata?: { totalTokens?: number; toolUses?: number };
    executionTime?: number;
  }>;
}): {
  tool: IAgentToolPort;
  executed: Array<Record<string, unknown>>;
  stopped: string[];
} {
  const executed: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const tool: IAgentToolPort = {
    stopAgent: (taskId: string) => {
      stopped.push(taskId);
      return true;
    },
    execute: async (input) => {
      executed.push(input as Record<string, unknown>);
      if (options?.execute)
        return await options.execute(input as Record<string, unknown>);
      return {
        status: 'success',
        data: 'done',
        output: 'done',
        metadata: { totalTokens: 5, toolUses: 1 },
        executionTime: 1,
      };
    },
  };
  return { tool, executed, stopped };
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
});
