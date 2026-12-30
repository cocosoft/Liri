/**
 * Agent 任务列表映射与进度接口 progress 口径一致回归（issue #2521）。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator } from '@openliri/service/runtime/coordinator';
import type { IAgentToolPort } from '@openliri/kernel/spi';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { TaskType } from '../../src/tasks/types';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';
import { createTaskOpsFacade } from '../../src/entrypoints/coreApiAppDepsFacades';
import { getSharedSqliteTaskStore } from '../../src/tasks/db/sharedTaskStore';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-progress-progress-'));

function fakeTool(): IAgentToolPort {
  return {
    stopAgent: () => true,
    execute: async () => ({ status: 'success', data: 'ok', output: 'ok' }),
  };
}

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
});

afterAll(async () => {
  delete process.env.LIRI_DATA_DIR;
  try {
    rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  } catch {
    // Windows 共享句柄释放滞后交给系统临时目录清理
  }
});

describe('Agent 任务 progress 口径一致（issue #2521）', () => {
  test('列表映射与 getAgentProgress 对全部状态返回一致 progress', async () => {
    const { mapAgentTaskState } =
      await import('../../src/infrastructure/http/handlers/agent1-handlers');
    const ops = new SessionAgentOps({
      getCoordinator: () => new Coordinator({ checkIntervalMs: 1 }, fakeTool()),
      getTaskOps: createTaskOpsFacade(),
    } as never);
    const store = await getSharedSqliteTaskStore();

    const statuses = [
      TaskStatus.PENDING,
      TaskStatus.RUNNING,
      TaskStatus.BLOCKED,
      TaskStatus.COMPLETED,
      TaskStatus.FAILED,
      TaskStatus.KILLED,
      TaskStatus.LOST,
    ];
    const expected: Record<string, number> = {
      [TaskStatus.PENDING]: 0,
      [TaskStatus.RUNNING]: 50,
      [TaskStatus.BLOCKED]: 50,
      [TaskStatus.COMPLETED]: 100,
      [TaskStatus.FAILED]: 100,
      [TaskStatus.KILLED]: 100,
      [TaskStatus.LOST]: 100,
    };

    for (const status of statuses) {
      const id = `task-progress-consistency-${status}`;
      const state = {
        id,
        type: TaskType.LOCAL_AGENT,
        status,
        description: id,
        startTime: Date.now(),
        toolUseCount: 0,
        tokenCount: 0,
        outputFile: '',
        outputOffset: 0,
        notified: false,
        metadata: { agentTask: true },
      };
      await store.saveTaskState(state);

      const listProgress = mapAgentTaskState(state).progress as number;
      const progress = await ops.getAgentProgress(id);
      expect(progress?.progress).toBe(expected[status]);
      expect(listProgress).toBe(progress?.progress);
    }
  });
});
