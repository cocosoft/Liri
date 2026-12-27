/**
 * Agent 任务初始持久化失败回滚（issue #566）
 *
 * 初始 RUNNING 状态写入失败时，应回滚 Coordinator 中刚入队的 pending 任务，
 * 避免后续 executeAll 误执行孤儿任务。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';
import { getSharedSqliteTaskStore } from '../../src/tasks/db/sharedTaskStore';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-ops-persist-fail-'));

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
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

describe('SessionAgentOps 初始持久化失败回滚（issue #566）', () => {
  test('持久化失败时移除已入队任务并上抛错误，不触发 executeAll', async () => {
    const taskId = `task-persist-fail-${Date.now()}`;
    const stopCalls: string[] = [];
    let executeAllCalls = 0;
    const coordinator = {
      addTask: () => taskId,
      stopTask: (id: string) => {
        stopCalls.push(id);
        return true;
      },
      executeAll: async () => {
        executeAllCalls += 1;
        return { results: [] };
      },
    } as unknown as Coordinator;
    const ops = new SessionAgentOps({
      getCoordinator: () => coordinator,
    } as never);

    const store = await getSharedSqliteTaskStore();
    const original = store.saveTaskState;
    store.saveTaskState = async () => {
      throw new Error('disk full');
    };
    try {
      await expect(
        ops.executeAgentTask({
          description: '持久化失败任务',
          prompt: 'p',
          runInBackground: false,
        })
      ).rejects.toThrow('disk full');
    } finally {
      store.saveTaskState = original;
    }

    expect(stopCalls).toEqual([taskId]);
    expect(executeAllCalls).toBe(0);
  });
});
