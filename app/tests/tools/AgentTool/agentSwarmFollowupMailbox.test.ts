/**
 * Swarm 活跃 worker followup_task 信箱回归（issue #627）。
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import type { Tool } from '../../../src/tools/types/Tool';

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

describe('Swarm worker followup 信箱（issue #627）', () => {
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

  test('worker 执行期间可投递追加消息，messageSource 消费后清空，结束后失败', async () => {
    const tool = new AgentTool();
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let workerId = '';
    let messageSource:
      | (() => Array<{ role: 'user'; content: string }>)
      | undefined;

    Reflect.set(tool, 'engine', {
      execute: async (params: {
        agentId?: string;
        messageSource?: () => Array<{ role: 'user'; content: string }>;
      }) => {
        workerId = params.agentId ?? '';
        messageSource = params.messageSource;
        startedResolve();
        await gate;
        return {
          output: 'worker-done',
          completed: true,
          timedOut: false,
          tokenUsage: { totalTokens: 1 },
        };
      },
      abort: () => true,
      ownerSessionId: () => undefined,
    });

    const run = tool.execute({
      description: '批次',
      prompt: '总任务',
      tasks: [{ id: 't1', description: '子任务', prompt: 'p' }],
    });
    await started;
    expect(workerId).toBeTruthy();

    const delivery = tool.deliverMessage(workerId, '补充检查边界');
    expect(delivery).toEqual({ delivered: true, queued: true });
    expect(messageSource?.()).toEqual([
      { role: 'user', content: '补充检查边界' },
    ]);
    expect(messageSource?.()).toEqual([]);

    release();
    await run;
    expect(tool.deliverMessage(workerId, '结束后投递').delivered).toBe(false);
  });
});
