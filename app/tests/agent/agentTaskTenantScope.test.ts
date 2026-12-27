/**
 * Agent 任务状态多租户隔离（issue #179）
 *
 * `getSharedSqliteTaskStore()` 默认应使用当前请求身份的租户库路径：
 * - 已认证租户 A/B 任务状态互相隔离；
 * - 本地身份仍与 `resolveDbPath()` 同路径（桌面/CLI 零变更）。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { closeScopedResourcesForTenant } from '@openliri/kernel/identity/scopedResources.js';
import type { Principal } from '@openliri/kernel/identity/principal';
import { resolveDbPath } from '@openliri/infra/environment';
import { TaskStatus } from '@openliri/kernel/taskStatus';
import { TaskType } from '../../src/tasks/types';
import { getSharedSqliteTaskStore } from '../../src/tasks/db/sharedTaskStore';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-task-tenant-'));
const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
const principalA: Principal = {
  tenantId: `agent-a-${suffix}`,
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: `agent-b-${suffix}`,
  userId: 'bob',
  roles: ['user'],
};

const as = <T>(principal: Principal, fn: () => T): T =>
  runWithPrincipal(principal, fn);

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

describe('Agent 任务状态多租户隔离（issue #179）', () => {
  test('不同租户的 TaskStore 实例与任务状态互相隔离', async () => {
    const storeA = await as(principalA, () => getSharedSqliteTaskStore());
    const taskId = `task-tenant-a-${suffix}`;
    await storeA.saveTaskState({
      id: taskId,
      type: TaskType.LOCAL_AGENT,
      status: TaskStatus.RUNNING,
      description: '租户 A 的 Agent 任务',
      startTime: Date.now(),
      toolUseCount: 0,
      tokenCount: 0,
      outputFile: '',
      outputOffset: 0,
      notified: false,
      metadata: { agentTask: true },
    });

    const storeB = await as(principalB, () => getSharedSqliteTaskStore());
    expect(storeB).not.toBe(storeA);
    expect(await as(principalB, () => storeB.getTaskState(taskId))).toBeNull();
    expect((await as(principalA, () => storeA.getTaskState(taskId)))?.id).toBe(
      taskId
    );
  });

  test('租户清理关闭共享任务库连接并摘除缓存（issue #1087）', async () => {
    const store = await as(principalA, () => getSharedSqliteTaskStore());
    const closed = await closeScopedResourcesForTenant(principalA.tenantId);

    expect(closed.failed).toEqual([]);
    expect(closed.closed).toBeGreaterThanOrEqual(1);

    const reopened = await as(principalA, () => getSharedSqliteTaskStore());
    expect(reopened).not.toBe(store);
    const cleanup = await closeScopedResourcesForTenant(principalA.tenantId);
    expect(cleanup.failed).toEqual([]);
    expect(cleanup.closed).toBeGreaterThanOrEqual(1);
  });

  test('本地身份默认路径与 resolveDbPath 相同（桌面/CLI 零变更）', async () => {
    const localStore = await getSharedSqliteTaskStore();
    const explicit = await getSharedSqliteTaskStore(resolveDbPath());
    expect(localStore).toBe(explicit);
  });
});
