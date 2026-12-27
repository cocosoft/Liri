/**
 * Swarm 进度消息分母总任务数回归（issue #1091）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  getDailyBudget,
  resetDailyBudgetForTest,
} from '@modules/query/DailyBudgetManager';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('Swarm 进度消息分母（issue #1091）', () => {
  beforeEach(() => {
    resetDailyBudgetForTest();
    setAgentToolManager(() => [fakeTool('grep'), fakeTool('file_read')]);
  });

  afterEach(() => {
    resetDailyBudgetForTest();
    setAgentToolManager(() => []);
  });

  test('2 个任务只投递 1 个后被预算熔断 ⇒ 进度显示 1/2 tasks succeeded', async () => {
    const tool = new AgentTool({ maxConcurrentAgents: 1 });
    let calls = 0;
    Reflect.set(tool, 'engine', {
      execute: async () => {
        calls++;
        const budget = getDailyBudget();
        budget.setLimitUsd(1);
        budget.recordUsdUsage(2);
        return { output: `worker-${calls}`, completed: true, timedOut: false };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });

    const messages: string[] = [];
    await tool.execute(
      {
        description: '进度批次',
        prompt: '总任务',
        tasks: [
          { id: 't1', description: '任务一', prompt: 'p1' },
          { id: 't2', description: '任务二', prompt: 'p2' },
        ],
      },
      undefined,
      ((progress: { data?: { message?: string } }) => {
        if (progress.data?.message) messages.push(progress.data.message);
      }) as never
    );

    const complete = messages.find((m) =>
      m.includes('Parallel execution completed')
    );
    expect(complete).toBeDefined();
    expect(complete).toContain('1/2 tasks succeeded');
    expect(complete).not.toContain('1/1 tasks succeeded');
  });
});
