/**
 * Agent 运行台账多租户隔离（issue #366）
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { closeScopedResourcesForTenant } from '@openliri/kernel/identity/scopedResources.js';
import type { Principal } from '@openliri/kernel/identity/principal';
import {
  getAgentRunStore,
  setAgentRunStoreForTest,
  type AgentRunStore,
} from '@openliri/tool-agent/AgentTool/AgentRunStore';

const dataDir = mkdtempSync(join(tmpdir(), 'agent-run-tenant-'));
const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
const principalA: Principal = {
  tenantId: `run-a-${suffix}`,
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: `run-b-${suffix}`,
  userId: 'bob',
  roles: ['user'],
};

const as = <T>(principal: Principal, fn: () => T): T =>
  runWithPrincipal(principal, fn);

let originalOverride: AgentRunStore | null = null;

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
  originalOverride = getAgentRunStore();
  setAgentRunStoreForTest(null);
});

afterAll(() => {
  setAgentRunStoreForTest(originalOverride);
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

describe('Agent 运行台账多租户隔离（issue #366）', () => {
  test('不同租户的 AgentRunStore 实例与运行数据互相隔离', async () => {
    const storeA = as(principalA, () => getAgentRunStore());
    const runId = `run-tenant-a-${suffix}`;
    await storeA.startRun({
      toolCallId: runId,
      agentId: runId,
      name: '租户 A 的运行',
      agentType: 'general',
      status: 'running',
    });

    const storeB = as(principalB, () => getAgentRunStore());
    expect(storeB).not.toBe(storeA);
    expect(await as(principalB, () => storeB.getRun(runId))).toBeNull();
    expect(await as(principalA, () => storeA.getRun(runId))).not.toBeNull();

    storeA.close();
    storeB.close();
  });

  test('租户清理关闭运行台账连接并摘除缓存（issue #962）', async () => {
    const store = as(principalA, () => getAgentRunStore());
    const closed = await closeScopedResourcesForTenant(principalA.tenantId);

    expect(closed.failed).toEqual([]);
    expect(closed.closed).toBeGreaterThanOrEqual(1);

    const reopened = as(principalA, () => getAgentRunStore());
    expect(reopened).not.toBe(store);
    const cleanup = await closeScopedResourcesForTenant(principalA.tenantId);
    expect(cleanup.failed).toEqual([]);
    expect(cleanup.closed).toBeGreaterThanOrEqual(1);
  });
});
