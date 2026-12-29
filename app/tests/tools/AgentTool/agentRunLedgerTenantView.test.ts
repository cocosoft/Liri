/**
 * #2022：AgentRunLedger.view 按 principal 作用域校验，禁止跨租户查询 run 状态。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  getRequestPrincipalKey,
  runWithPrincipal,
} from '@openliri/kernel/identity/requestScope.js';
import type { Principal } from '@openliri/kernel/identity/principal';
import {
  getAgentRunLedger,
  resetAgentRunLedger,
} from '@openliri/tool-agent/AgentTool/AgentRunLedger';

const principalA: Principal = {
  tenantId: 'view-a',
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: 'view-b',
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

describe('#2022 AgentRunLedger view 租户隔离', () => {
  test('租户 B 按当前 principal 查询租户 A run ⇒ undefined；租户 A 可查', () => {
    const ledger = getAgentRunLedger();
    as(principalA, () =>
      ledger.register({
        id: 'run-a',
        name: 'A task',
        type: 'general',
        sessionId: 'sess-a',
      })
    );
    expect(
      as(principalA, () => ledger.view('run-a', getRequestPrincipalKey())?.id)
    ).toBe('run-a');
    expect(
      as(principalB, () => ledger.view('run-a', getRequestPrincipalKey()))
    ).toBeUndefined();
    // 本地身份同样不可跨租户读取
    expect(ledger.view('run-a', getRequestPrincipalKey())).toBeUndefined();
  });
});
