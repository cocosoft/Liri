/**
 * AgentTool.deliverMessage 多租户信箱隔离回归（issue #1184）。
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
  tenantId: 'mailbox-a',
  userId: 'alice',
  roles: ['user'],
};
const principalB: Principal = {
  tenantId: 'mailbox-b',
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

describe('AgentTool.deliverMessage 租户隔离（issue #1184）', () => {
  test('租户 B 不能向租户 A 的信箱投递，租户 A 自身可投递', () => {
    const tool = new AgentTool();
    const mailbox = [{ role: 'system', content: 'seed' }];
    const mailboxes = new Map<string, typeof mailbox>([['run-a', mailbox]]);
    Reflect.set(tool, 'activeMailboxes', mailboxes);
    as(principalA, () =>
      getAgentRunLedger().register({
        id: 'run-a',
        name: '任务 A',
        type: 'general',
        sessionId: 'sess-a',
      })
    );

    const deniedById = as(principalB, () =>
      tool.deliverMessage('run-a', 'secret')
    );
    expect(deniedById.delivered).toBe(false);
    const deniedByName = as(principalB, () =>
      tool.deliverMessage('任务 A', 'secret')
    );
    expect(deniedByName.delivered).toBe(false);
    expect(mailbox).toHaveLength(1);

    const delivered = as(principalA, () => tool.deliverMessage('run-a', 'hi'));
    expect(delivered).toEqual({ delivered: true, queued: true });
    expect(mailbox).toHaveLength(2);
    expect(mailbox[1]).toEqual({ role: 'user', content: 'hi' });
  });
});
