/**
 * 2026-12-02（高风险工具复核）：无人值守下 `EXTERNAL` 工具必须进 Inbox。
 *
 * 旧实现把 `WRITE_LOCAL` / `EXTERNAL` 合并处理，仅用 `inferRiskClass(name)` 排除 shell；
 * `team_create` / `team_delete` 名字含 create/delete ⇒ 被猜成 WRITE_LOCAL
 * ⇒ 无人值守（shouldAutoApprove=true）时被**自动批准**，与 RiskClass 契约
 * 「外部写入 → 进 Inbox」冲突。本用例锁死修正后的行为。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  PermissionChecker,
  setPermissionRuntimeDeps,
} from '@openliri/infra/permission/PermissionChecker';
import { RuleManager } from '@openliri/infra/permission/RuleManager';
import { PermissionDecisionType } from '@openliri/infra/permission/types/PermissionDecision';

let submits = 0;

setPermissionRuntimeDeps({
  unattendedMode: {
    isUnattended: () => true,
    shouldAutoApprove: () => true,
  },
  inboxManager: {
    submit: async () => {
      submits += 1;
      return { id: 'inbox-unattended-test' };
    },
  },
});

afterAll(() => {
  // 复位为「未注入」（与其它用例的初始状态一致），避免 Stub Inbox 污染同 worker 的断言
  setPermissionRuntimeDeps(null);
});

describe('无人值守：EXTERNAL 不得自动放行', () => {
  it('team_create（external）⇒ ask + 提交 Inbox（不自动批准）', async () => {
    submits = 0;
    const checker = new PermissionChecker(new RuleManager());
    const decision = await checker.checkPermission(
      { name: 'team_create', riskClass: 'external' } as never,
      {},
      { toolName: 'team_create', input: {}, sessionId: 's1' } as never
    );

    expect(decision.type).toBe(PermissionDecisionType.ASK);
    expect(submits).toBe(1);
  });

  it('file_write（write）⇒ 无人值守仍可自动批准（本地写不受影响）', async () => {
    submits = 0;
    const checker = new PermissionChecker(new RuleManager());
    const decision = await checker.checkPermission(
      { name: 'file_write', riskClass: 'write' } as never,
      {},
      { toolName: 'file_write', input: {}, sessionId: 's1' } as never
    );

    expect(decision.type).toBe(PermissionDecisionType.ALLOW);
    expect(submits).toBe(0);
  });
});
