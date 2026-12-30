/**
 * Agent 任务持久化恢复（issue #396）
 *
 * 真实 LOST 状态的 Agent 任务在 TaskStore 中，恢复必须落到持久化存储：
 * 状态重置为 PENDING、清空 endTime/error、写 recovered 审计。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { TaskType } from '../../src/tasks/types';
import { getSharedSqliteTaskStore } from '../../src/tasks/db/sharedTaskStore';

const dirs: string[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-agent-task-recover-'));
  dirs.push(dir);
  return join(dir, 'tasks.db');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    } catch {
      // Windows 临时目录清理延迟不影响断言
    }
  }
});

function agentState(
  id: string,
  status: TaskStatus,
  extra: Record<string, unknown> = {}
) {
  return {
    id,
    type: TaskType.LOCAL_AGENT,
    status,
    description: 'Agent 任务',
    startTime: Date.now() - 5000,
    endTime: Date.now() - 1000,
    toolUseCount: 0,
    tokenCount: 0,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    error: 'Task lost: no progress update',
    metadata: { agentTask: true },
    ...extra,
  } as never;
}

describe('Agent 任务持久化恢复（issue #396）', () => {
  test('LOST Agent 任务恢复为 PENDING 并清空终态字段、写审计', async () => {
    const store = await getSharedSqliteTaskStore(tempDbPath());
    const id = 'agent-lost-1';
    await store.saveTaskState(agentState(id, TaskStatus.LOST));

    const recovered = await store.recoverLostTask(id);
    expect(recovered).toBe(true);

    const after = await store.getTaskState(id);
    expect(after?.status).toBe(TaskStatus.PENDING);
    expect(after?.endTime).toBeUndefined();
    expect(after?.error).toBeUndefined();

    const audit = await store.queryAuditLogs(id);
    expect(
      audit.some(
        (entry) =>
          entry.eventType === 'recovered' &&
          entry.oldStatus === TaskStatus.LOST &&
          entry.newStatus === TaskStatus.PENDING
      )
    ).toBe(true);
    await store.close();
  });

  test('恢复清空上次尝试残留的执行结果与用量（#2565）', async () => {
    const store = await getSharedSqliteTaskStore(tempDbPath());
    const id = 'agent-lost-stale-1';
    await store.saveTaskState(
      agentState(id, TaskStatus.LOST, {
        tokenCount: 1234,
        toolUseCount: 42,
        outputFile: '/tmp/old-output.txt',
        outputOffset: 99,
        metadata: {
          agentTask: true,
          subagentType: 'researcher',
          result: 'stale result from previous attempt',
        },
      })
    );

    expect(await store.recoverLostTask(id)).toBe(true);

    const after = await store.getTaskState(id);
    expect(after?.status).toBe(TaskStatus.PENDING);
    expect(after?.tokenCount).toBe(0);
    expect(after?.toolUseCount).toBe(0);
    expect(after?.outputFile).toBe('');
    expect(after?.outputOffset).toBe(0);
    const meta = (after?.metadata ?? {}) as Record<string, unknown>;
    expect(meta.result).toBeUndefined();
    // 非结果类 metadata（归属/类型）必须保留
    expect(meta.agentTask).toBe(true);
    expect(meta.subagentType).toBe('researcher');
    await store.close();
  });

  test('非 LOST 任务与不存在任务不恢复且无副作用', async () => {
    const store = await getSharedSqliteTaskStore(tempDbPath());
    const id = 'agent-running-1';
    await store.saveTaskState(
      agentState(id, TaskStatus.RUNNING, {
        endTime: undefined,
        error: undefined,
      })
    );

    expect(await store.recoverLostTask(id)).toBe(false);
    expect((await store.getTaskState(id))?.status).toBe(TaskStatus.RUNNING);
    expect(await store.recoverLostTask('missing-task')).toBe(false);
    expect(await store.queryAuditLogs(id)).toEqual([]);
    await store.close();
  });
});
