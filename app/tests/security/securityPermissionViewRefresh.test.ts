/**
 * SecurityPermissionView 规则刷新回归（issue #155）
 *
 * 锁三件事：
 * ① 重同步周期到期后，主权限模块新增 deny 立即生效；
 * ② 撤销 deny 后旧同步规则被移除，判定恢复默认；
 * ③ 手工 addRule 的规则在重同步后仍保留。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { SecurityPermissionView } from '@openliri/infra/security';
import { setMainPermissionRuleSource } from '@openliri/infra/security/permissionRuleSource';
import {
  PermissionBehavior,
  PermissionRuleSource,
  type PermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';

const NOW = new Date('2026-12-27T00:00:00.000Z');
let disposeSource: (() => void) | null = null;

function denyRule(toolName: string): PermissionRule {
  return {
    id: `deny-${toolName}`,
    behavior: PermissionBehavior.DENY,
    toolName,
    source: PermissionRuleSource.SYSTEM,
    priority: 100,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

afterEach(() => {
  disposeSource?.();
  disposeSource = null;
});

describe('SecurityPermissionView 规则刷新（issue #155）', () => {
  it('重同步周期到期后新增 deny 生效，撤销 deny 后解除', () => {
    let rules: PermissionRule[] = [];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const view = new SecurityPermissionView(true, 0);

    expect(view.checkToolPermission('bash')).toBe(true);

    rules = [denyRule('bash')];
    expect(view.checkToolPermission('bash')).toBe(false);

    rules = [];
    expect(view.checkToolPermission('bash')).toBe(true);
  });

  it('重同步不会清除手工 addRule 的规则', () => {
    let rules: PermissionRule[] = [];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const view = new SecurityPermissionView(true, 0);
    view.addRule({
      id: 'manual-deny-manual-tool',
      type: 'tool' as never,
      name: 'manual_tool',
      allowed: false,
      description: 'manual rule',
      createdAt: new Date(),
    });

    rules = [denyRule('bash')];
    expect(view.checkToolPermission('bash')).toBe(false);
    rules = [];
    expect(view.checkToolPermission('bash')).toBe(true);
    expect(view.checkToolPermission('manual_tool')).toBe(false);
  });

  it('规则源缺失时保留上一次成功同步的 deny 规则', () => {
    let rules: PermissionRule[] = [denyRule('bash')];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const view = new SecurityPermissionView(true, 0);
    expect(view.checkToolPermission('bash')).toBe(false);

    disposeSource();
    disposeSource = null;
    expect(view.checkToolPermission('bash')).toBe(false);
  });
});
