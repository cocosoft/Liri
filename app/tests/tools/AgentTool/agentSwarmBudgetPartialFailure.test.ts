/**
 * Swarm 预算熔断部分未投递归因回归（issue #1029）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  buildSwarmFailureReason,
  formatSwarmProgressMessage,
} from '@openliri/tool-agent/AgentTool/swarmPath';
import {
  getDailyBudget,
  resetDailyBudgetForTest,
} from '@modules/query/DailyBudgetManager';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('Swarm 预算熔断部分未投递归因（issue #1029）', () => {
  beforeEach(() => {
    resetDailyBudgetForTest();
    setAgentToolManager(() => [fakeTool('grep'), fakeTool('file_read')]);
  });

  afterEach(() => {
    resetDailyBudgetForTest();
    setAgentToolManager(() => []);
  });

  test('AgentTool metadata.partialFailure 按未投递任务计数而非 0/N worker', async () => {
    const tool = new AgentTool({ maxConcurrentAgents: 1 });
    let calls = 0;
    Reflect.set(tool, 'engine', {
      execute: async () => {
        calls++;
        const budget = getDailyBudget();
        budget.setLimitUsd(1);
        budget.recordUsdUsage(2);
        return {
          output: `worker-${calls}`,
          completed: true,
          timedOut: false,
        };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });

    const result = await tool.execute({
      description: '预算批次',
      prompt: '总任务',
      tasks: [
        { id: 't1', description: '任务一', prompt: 'p1' },
        { id: 't2', description: '任务二', prompt: 'p2' },
      ],
    });

    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const meta = result.metadata as Record<string, unknown>;
    expect(meta['completed']).toBe(false);
    expect(meta['cancelledTaskCount']).toBe(1);
    const partial = String(meta['partialFailure']);
    expect(partial).toContain('1/2 个任务未投递');
    expect(partial).not.toContain('0/1 个 worker');
  });

  test('cancelledFact=false 的投递缺口不标注“批次被取消”', () => {
    const reason = buildSwarmFailureReason({
      batchOk: false,
      failedCount: 0,
      workerCount: 1,
      cancelledCount: 1,
      cancelledFact: false,
      gateIncomplete: false,
      verifySkipped: 0,
      okCount: 1,
      totalTasks: 2,
    });
    expect(reason).toBe('1 个任务未投递（批次未完成）');

    const progress = formatSwarmProgressMessage({
      okCount: 1,
      workerCount: 1,
      cancelledCount: 1,
      cancelledFact: false,
      gated: false,
      allPassed: false,
    });
    expect(progress).toBe(
      'Parallel execution completed: 1/1 tasks succeeded（未完成：1 个任务未投递）'
    );
  });
});
