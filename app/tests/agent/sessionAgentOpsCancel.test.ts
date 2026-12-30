/**
 * SessionAgentOps Agent 任务取消/终态/进度回退（issue #136）
 *
 * 使用临时数据目录 + 真实 shared SqliteTaskStore，但 Coordinator/AgentTool 全部使用桩，
 * 不启动真实模型。
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator } from '@openliri/service/runtime/coordinator';
import type { IAgentToolPort } from '@openliri/kernel/spi';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { TaskType } from '../../src/tasks/types';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';
import { executeAgentTask } from '../../src/entrypoints/agentTaskOpsImpl';
import { createTaskOpsFacade } from '../../src/entrypoints/coreApiAppDepsFacades';
import { getSharedSqliteTaskStore } from '../../src/tasks/db/sharedTaskStore';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-ops-cancel-'));
let seq = 0;

function fakeTool(): IAgentToolPort {
  return {
    stopAgent: () => true,
    execute: async () => ({ status: 'success', data: 'ok', output: 'ok' }),
  };
}

function makeOps(coordinator: Coordinator): SessionAgentOps {
  return new SessionAgentOps({
    getCoordinator: () => coordinator,
    getTaskOps: createTaskOpsFacade(),
  } as never);
}

async function saveTask(
  id: string,
  status: TaskStatus,
  description = '任务'
): Promise<void> {
  const store = await getSharedSqliteTaskStore();
  await store.saveTaskState({
    id,
    type: TaskType.LOCAL_AGENT,
    status,
    description,
    startTime: Date.now(),
    toolUseCount: 0,
    tokenCount: 0,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    metadata: { agentTask: true },
  });
}

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
});

beforeEach(() => {
  seq += 1;
});

afterAll(() => {
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  } catch {
    // Windows：共享单例句柄释放滞后，交给系统临时目录清理
  }
});

describe('SessionAgentOps cancel/progress（issue #136）', () => {
  test('取消活跃任务：stopTask 受理并将 TaskStore 更新为 KILLED', async () => {
    const coordinator = new Coordinator({ checkIntervalMs: 1 }, fakeTool());
    const taskId = coordinator.addTask({
      description: '排队任务',
      prompt: 'p',
    });
    await saveTask(taskId, TaskStatus.PENDING);
    const ops = makeOps(coordinator);

    expect(await ops.cancelAgentTask(taskId)).toBe(true);
    const state = await (await getSharedSqliteTaskStore()).getTaskState(taskId);
    expect(state?.status).toBe(TaskStatus.KILLED);
    expect(Number.isFinite(state?.endTime)).toBe(true);
  });

  test('取消重启遗留的 running 任务：内存未命中但持久层收敛为 KILLED', async () => {
    const taskId = `task-stale-${seq}`;
    await saveTask(taskId, TaskStatus.RUNNING);
    const ops = makeOps(new Coordinator({ checkIntervalMs: 1 }, fakeTool()));

    expect(await ops.cancelAgentTask(taskId)).toBe(true);
    const state = await (await getSharedSqliteTaskStore()).getTaskState(taskId);
    expect(state?.status).toBe(TaskStatus.KILLED);
  });

  test('取消不存在/已终态任务返回 false', async () => {
    const doneId = `task-done-${seq}`;
    await saveTask(doneId, TaskStatus.COMPLETED);
    const ops = makeOps(new Coordinator({ checkIntervalMs: 1 }, fakeTool()));

    expect(await ops.cancelAgentTask(`missing-${seq}`)).toBe(false);
    expect(await ops.cancelAgentTask(doneId)).toBe(false);
    const state = await (await getSharedSqliteTaskStore()).getTaskState(doneId);
    expect(state?.status).toBe(TaskStatus.COMPLETED);
  });

  test('executeAgentTask 将 stopped 终态持久化为 KILLED', async () => {
    const taskId = `task-stopped-${seq}`;
    const start = Date.now();
    const fakeCoordinator = {
      addTask: () => taskId,
      executeAll: async () => ({
        results: [
          {
            id: taskId,
            description: '取消任务',
            prompt: 'p',
            status: 'stopped',
            startTime: start,
            endTime: start + 5,
          },
        ],
      }),
      getTaskStatus: () => undefined,
    } as unknown as Coordinator;

    await executeAgentTask(
      {
        description: '取消任务',
        prompt: 'p',
        runInBackground: false,
      },
      fakeCoordinator
    );
    const state = await (await getSharedSqliteTaskStore()).getTaskState(taskId);
    expect(state?.status).toBe(TaskStatus.KILLED);
  });

  test('getAgentProgress 内存未命中时回退 TaskStore 终态', async () => {
    const taskId = `task-progress-${seq}`;
    await saveTask(taskId, TaskStatus.COMPLETED, '已完成任务');
    const ops = makeOps(new Coordinator({ checkIntervalMs: 1 }, fakeTool()));

    const progress = await ops.getAgentProgress(taskId);
    expect(progress).toEqual({
      agentId: taskId,
      state: TaskStatus.COMPLETED,
      progress: 100,
      message: '已完成任务',
    });
  });

  test('后台任务取消后完成回调不覆盖 KILLED（issue #1110）', async () => {
    const taskId = `task-bg-cancel-${seq}`;
    const start = Date.now();
    let resolveExecute!: (value: { results: unknown[] }) => void;
    const fakeCoordinator = {
      addTask: () => taskId,
      executeAll: () =>
        new Promise<{ results: unknown[] }>((resolve) => {
          resolveExecute = resolve;
        }),
      stopTask: () => true,
      getTaskStatus: () => undefined,
    } as unknown as Coordinator;
    const ops = makeOps(fakeCoordinator);

    const result = await executeAgentTask(
      {
        description: '后台取消任务',
        prompt: 'p',
        runInBackground: true,
      },
      fakeCoordinator
    );
    expect(result.state).toBe('running');
    expect(await ops.cancelAgentTask(taskId)).toBe(true);

    resolveExecute({
      results: [
        {
          id: taskId,
          description: '后台取消任务',
          prompt: 'p',
          status: 'completed',
          result: 'late success',
          startTime: start,
          endTime: Date.now(),
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const state = await (await getSharedSqliteTaskStore()).getTaskState(taskId);
    expect(state?.status).toBe(TaskStatus.KILLED);
  });

  test('取消不存在/非 Agent/终态任务不得调用 coordinator.stopTask（issue #2518）', async () => {
    let stopCalls = 0;
    const fakeCoordinator = {
      stopTask: () => {
        stopCalls++;
        return true;
      },
      getTaskStatus: () => undefined,
    } as unknown as Coordinator;
    const ops = makeOps(fakeCoordinator);
    const store = await getSharedSqliteTaskStore();

    expect(await ops.cancelAgentTask(`missing-stop-${seq}`)).toBe(false);
    expect(stopCalls).toBe(0);

    const nonAgentId = `task-non-agent-stop-${seq}`;
    await store.saveTaskState({
      id: nonAgentId,
      type: TaskType.NOTE,
      status: TaskStatus.PENDING,
      description: '非 Agent 任务',
      startTime: Date.now(),
      toolUseCount: 0,
      tokenCount: 0,
      outputFile: '',
      outputOffset: 0,
      notified: false,
      metadata: {},
    });
    expect(await ops.cancelAgentTask(nonAgentId)).toBe(false);
    expect(stopCalls).toBe(0);

    const doneId = `task-terminal-stop-${seq}`;
    await saveTask(doneId, TaskStatus.COMPLETED);
    expect(await ops.cancelAgentTask(doneId)).toBe(false);
    expect(stopCalls).toBe(0);
  });

  test('后台任务结果缺项时收敛为 FAILED 而非永久 RUNNING', async () => {
    const taskId = `task-bg-missing-${seq}`;
    const fakeCoordinator = {
      addTask: () => taskId,
      executeAll: async () => ({ results: [] }),
      getTaskStatus: () => undefined,
    } as unknown as Coordinator;

    const result = await executeAgentTask(
      {
        description: '后台缺结果任务',
        prompt: 'p',
        runInBackground: true,
      },
      fakeCoordinator
    );
    expect(result.state).toBe('running');

    const store = await getSharedSqliteTaskStore();
    const deadline = Date.now() + 1000;
    let state = await store.getTaskState(taskId);
    while (state?.status === TaskStatus.RUNNING && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      state = await store.getTaskState(taskId);
    }

    expect(state?.status).toBe(TaskStatus.FAILED);
    expect(Number.isFinite(state?.endTime)).toBe(true);
    expect(state?.error).toContain('未返回');
  });

  test('固定 taskId 重新入队并持久化 prompt（#2565）', async () => {
    const taskId = `recovered-fixed-${seq}`;
    const start = Date.now();
    let addTaskOptions: { id?: string } | undefined;
    const fakeCoordinator = {
      addTask: (_task: unknown, options?: { id?: string }) => {
        addTaskOptions = options;
        return options?.id ?? taskId;
      },
      executeAll: async () => ({
        results: [
          {
            id: taskId,
            description: '恢复任务',
            prompt: '恢复后执行',
            status: 'completed',
            result: 'done',
            startTime: start,
            endTime: start + 5,
          },
        ],
      }),
      getTaskStatus: () => undefined,
    } as unknown as Coordinator;

    await executeAgentTask(
      {
        description: '恢复任务',
        prompt: '恢复后执行',
        runInBackground: false,
        taskId,
      },
      fakeCoordinator
    );

    expect(addTaskOptions).toEqual({ id: taskId });
    const state = await (await getSharedSqliteTaskStore()).getTaskState(taskId);
    expect(state?.status).toBe(TaskStatus.COMPLETED);
    expect(state?.metadata?.prompt).toBe('恢复后执行');
  });
});
