/**
 * AgentTool tasks[] + run_in_background 回归（issue #731）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import { getAgentRunStore } from '@openliri/tool-agent/AgentTool/AgentRunStore';
import { getAgentRunLedger } from '@openliri/tool-agent/AgentTool/AgentRunLedger';
import { taskRegistry } from '@openliri/tasks/TaskRegistry';
import type { Tool } from '../../../src/tools/types/Tool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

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

function waitForAsync(
  predicate: () => Promise<boolean>,
  timeoutMs = 2000
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      if (await predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error('waitForAsync timeout'));
      }
      setTimeout(tick, 5);
    };
    void tick();
  });
}

function raceTimeout<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | '__timeout__'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('__timeout__'), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve('__timeout__');
      }
    );
  });
}

describe('AgentTool tasks[] 后台执行（issue #731）', () => {
  beforeEach(() => {
    setAgentToolManager(() => [
      fakeTool('grep'),
      fakeTool('glob'),
      fakeTool('file_read'),
    ]);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
  });

  test('tasks + run_in_background 立即返回 taskId，后台执行并收尾', async () => {
    const tool = new AgentTool();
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
        return {
          output: 'bg-worker-ok',
          completed: true,
          timedOut: false,
          tokenUsage: { totalTokens: 1 },
        };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
    });

    const execPromise = tool.execute({
      description: '后台批次',
      prompt: '总任务',
      tasks: [{ id: 't1', description: '子任务', prompt: 'p' }],
      run_in_background: true,
    });

    try {
      const first = await raceTimeout(execPromise, 200);
      expect(first).not.toBe('__timeout__');
      if (first === '__timeout__') return;
      const result = first as Awaited<typeof execPromise>;
      expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
      const meta = result.metadata as Record<string, unknown>;
      expect(meta['background']).toBe(true);
      const taskId = String(meta['taskId']);
      const agentId = String(meta['agentId']);
      expect(taskId).toBeTruthy();
      expect(agentId).toBeTruthy();
      expect(taskRegistry.getTaskInfo(taskId)).toBeDefined();

      await started;
      expect(getAgentRunLedger().view(agentId)?.status).toBe('running');

      release();
      await waitForAsync(async () => {
        const row = await getAgentRunStore().getRun(agentId);
        return (
          row?.status === 'completed' &&
          getAgentRunLedger().viewActive(agentId) === undefined
        );
      });
      const row = await getAgentRunStore().getRun(agentId);
      expect(row?.status).toBe('completed');
    } finally {
      release();
      await execPromise.catch(() => undefined);
    }
  });
});
