/**
 * Swarm 编排 worker 父子 run 谱系回归（issue #432）：
 * - worker 行挂到批次行（parentAgentId / depth / agentPath / listChildren）；
 * - worker 引擎上下文继承 worker 自身 agentId（嵌套子代理不再成为孤儿或挂到祖辈）；
 * - 描述符解析失败的 worker 行同样保留父子关系。
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { unlinkSync } from 'fs';
import {
  AgentTool,
  setAgentToolManager,
} from '@openliri/tool-agent/AgentTool/AgentTool';
import type { Tool } from '../../../src/tools/types/Tool';
import { getAgentRunStore } from '@openliri/tool-agent/AgentTool/AgentRunStore';
import {
  TaskGoalStore,
  setTaskGoalStoreForTest,
} from '../../../src/tasks/goal/TaskGoalStore';

interface CapturedEngineCall {
  agentId: string;
  toolContext?: {
    agentId?: string;
    subagentDepth?: number;
    sessionId?: string;
  };
}

function fakeTool(name: string): Tool {
  return {
    name,
    getInfo: () => ({ name, description: `${name} tool`, params: [] }),
  } as unknown as Tool;
}

function installEngine(tool: AgentTool): CapturedEngineCall[] {
  const calls: CapturedEngineCall[] = [];
  Reflect.set(tool, 'engine', {
    execute: async (params: {
      agentId?: string;
      toolContext?: CapturedEngineCall['toolContext'];
    }) => {
      calls.push({
        agentId: params.agentId ?? '',
        ...(params.toolContext ? { toolContext: params.toolContext } : {}),
      });
      return {
        output: 'worker-out',
        completed: true,
        timedOut: false,
        tokenUsage: { totalTokens: 1 },
      };
    },
    abort: () => true,
    ownerSessionId: () => undefined,
  });
  return calls;
}

function installResolver(
  tool: AgentTool,
  resolve: () =>
    | { ok: true; source: string; systemPrompt: string }
    | { ok: false; error: string }
): void {
  Reflect.set(tool, 'resolveAgentDescriptor', async () => resolve());
}

describe('swarm worker 父子 run 谱系（issue #432）', () => {
  let goalStore: TaskGoalStore | undefined;
  let goalDbPath = '';

  beforeEach(() => {
    setAgentToolManager(() => [
      fakeTool('grep'),
      fakeTool('glob'),
      fakeTool('file_read'),
    ]);
    goalDbPath = join(
      tmpdir(),
      `swarm-hierarchy-goal-${randomUUID().slice(0, 8)}.db`
    );
    goalStore = new TaskGoalStore(goalDbPath);
    setTaskGoalStoreForTest(goalStore);
  });

  afterEach(() => {
    setAgentToolManager(() => []);
    setTaskGoalStoreForTest(null);
    goalStore?.close();
    goalStore = undefined;
    if (goalDbPath) {
      try {
        unlinkSync(goalDbPath);
      } catch {
        // @ignore-catch — 清理临时库失败不影响断言
      }
      goalDbPath = '';
    }
  });

  test('worker 行挂到批次父节点，worker 引擎上下文写入自身 agentId', async () => {
    const tool = new AgentTool();
    const calls = installEngine(tool);

    const result = await tool.execute(
      {
        description: '并行批次',
        prompt: '总任务',
        tasks: [{ id: 'task-0', description: '子任务 0', prompt: 'p0' }],
      },
      { sessionId: `sess-hierarchy-${randomUUID().slice(0, 8)}` } as never
    );

    const batchId = String(
      (result.metadata as Record<string, unknown>)['agentId']
    );
    const store = getAgentRunStore();
    const rows = await store.listRuns();
    const batchRow = rows.find((r) => r.toolCallId === batchId);
    const workerRow = rows.find((r) => r.toolCallId === `${batchId}::task-0`);

    expect(batchRow).toBeDefined();
    expect(workerRow).toBeDefined();
    expect(workerRow?.parentAgentId).toBe(batchId);
    expect(workerRow?.depth).toBe((batchRow?.depth ?? 0) + 1);
    expect(workerRow?.agentPath).toBe(
      `${batchRow?.agentPath}/${batchId}::task-0`
    );
    expect(
      (await store.listChildren(batchId)).map((r) => r.toolCallId)
    ).toContain(`${batchId}::task-0`);

    expect(calls).toHaveLength(1);
    expect(calls[0].agentId).toBe(`${batchId}::task-0`);
    expect(calls[0].toolContext?.agentId).toBe(`${batchId}::task-0`);
    expect(calls[0].toolContext?.subagentDepth).toBe(1);
  });

  test('描述符解析失败的 worker 行同样挂到批次父节点', async () => {
    const tool = new AgentTool();
    installEngine(tool);
    installResolver(tool, () => ({
      ok: false,
      error: '未知的 subagent_type "foo"',
    }));

    const result = await tool.execute(
      {
        description: '并行批次',
        prompt: '总任务',
        tasks: [
          {
            id: 'bad-0',
            description: '非法类型任务',
            prompt: 'p0',
            subagent_type: 'foo',
          },
        ],
      },
      { sessionId: `sess-hierarchy-bad-${randomUUID().slice(0, 8)}` } as never
    );

    const batchId = String(
      (result.metadata as Record<string, unknown>)['agentId']
    );
    const row = await getAgentRunStore().getRun(`${batchId}::bad-0`);
    expect(row).not.toBeNull();
    expect(row?.status).toBe('failed');
    expect(row?.parentAgentId).toBe(batchId);
    expect(row?.agentPath).toBe(`${batchId}/${batchId}::bad-0`);
  });
});
