/**
 * Agent 活跃运行投影多租户隔离（issue #394）
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import type { Principal } from '@openliri/kernel/identity/principal';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import {
  getAgentRunLedger,
  resetAgentRunLedger,
} from '@openliri/tool-agent/AgentTool/AgentRunLedger';

const principalA: Principal = {
  tenantId: 'active-a',
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: 'active-b',
  userId: 'bob',
  roles: ['user'],
};

const as = <T>(principal: Principal, fn: () => T): T =>
  runWithPrincipal(principal, fn);

beforeEach(() => {
  resetAgentRunLedger();
});

afterEach(() => {
  resetAgentRunLedger();
});

describe('Agent 活跃运行投影多租户隔离（issue #394）', () => {
  test('getActiveAgents 仅返回当前租户的活跃子代理', () => {
    const tool = new AgentTool();
    const ledger = getAgentRunLedger();
    as(principalA, () =>
      ledger.register({
        id: 'run-a',
        name: '租户 A 任务',
        type: 'general',
        sessionId: 'sess-a',
      })
    );
    as(principalB, () =>
      ledger.register({
        id: 'run-b',
        name: '租户 B 任务',
        type: 'general',
        sessionId: 'sess-b',
      })
    );

    expect(
      as(principalA, () => tool.getActiveAgents().map((a) => a.id))
    ).toEqual(['run-a']);
    expect(
      as(principalB, () => tool.getActiveAgents().map((a) => a.id))
    ).toEqual(['run-b']);
    // 本地身份看不到租户 A/B 的活跃项
    expect(tool.getActiveAgents()).toEqual([]);
    // 全量查询仍可见两条（内部并发/统计语义不变）
    expect(
      ledger
        .listActive()
        .map((a) => a.id)
        .sort()
    ).toEqual(['run-a', 'run-b']);
  });
});
