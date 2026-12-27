/**
 * 后台 Agent 任务 task kill 联动中止回归（issue #754）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { taskRegistry } from '@openliri/tasks/TaskRegistry';
import { TaskStatus } from '@openliri/tasks/types';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('waitFor timeout'));
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

describe('后台 Agent 任务停止联动（issue #754）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [fakeTool('grep')]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('taskRegistry.kill(taskId) abort 底层 run 并保持 KILLED', async () => {
    const tool = new AgentTool();
    const abortCalls: string[] = [];
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    Reflect.set(tool, 'engine', {
      execute: async () => {
        startedResolve();
        await gate;
        return { output: 'done', completed: true, timedOut: false };
      },
      abort: (agentId: string) => {
        abortCalls.push(agentId);
        return true;
      },
      ownerSessionId: () => undefined,
      getActiveAgents: () => [],
    });
    Reflect.set(tool, 'resolveAgentDescriptor', async () => ({
      ok: true,
      source: 'builtin',
      systemPrompt: 'P',
    }));

    const result = await tool.execute({
      description: '后台任务',
      prompt: '做点事',
      subagent_type: 'explore',
      run_in_background: true,
    });
    expect(result.status).toBe('success');
    const meta = result.metadata as Record<string, unknown>;
    const taskId = String(meta['taskId']);
    const agentId = String(meta['agentId']);
    await started;

    try {
      await taskRegistry.kill(taskId);
      expect(abortCalls).toEqual([agentId]);
      expect(getAgentRunLedger().view(agentId)?.status).toBe(
        'cancel_requested'
      );
      expect(taskRegistry.getTaskInfo(taskId)?.status).toBe(TaskStatus.KILLED);

      release();
      await waitFor(
        () => getAgentRunLedger().viewActive(agentId) === undefined
      );
      // run 收尾回调不得把已 KILLED 的任务覆盖回 completed/failed
      expect(taskRegistry.getTaskInfo(taskId)?.status).toBe(TaskStatus.KILLED);
    } finally {
      release();
    }
  });
});
