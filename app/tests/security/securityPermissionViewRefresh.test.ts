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

function denyRule(toolName: string, contentPattern?: string): PermissionRule {
  return {
    id: `deny-${toolName}${contentPattern ? `-${contentPattern}` : ''}`,
    behavior: PermissionBehavior.DENY,
    toolName,
    ...(contentPattern ? { contentPattern } : {}),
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

  it('内容级 deny 只拦截匹配命令，同工具其他命令放行', () => {
    const rules: PermissionRule[] = [denyRule('bash', '^cat ')];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const view = new SecurityPermissionView(true, 0);

    expect(view.checkToolPermission('bash', { command: 'cat /etc/passwd' })).toBe(
      false
    );
    expect(view.checkToolPermission('bash', { command: 'ls -la' })).toBe(true);
  });

  it('同工具多条内容级 deny 互不覆盖', () => {
    const rules: PermissionRule[] = [
      denyRule('bash', '^cat '),
      denyRule('bash', '^rm '),
    ];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const view = new SecurityPermissionView(true, 0);

    expect(view.checkToolPermission('bash', { command: 'cat a.txt' })).toBe(
      false
    );
    expect(view.checkToolPermission('bash', { command: 'rm a.txt' })).toBe(
      false
    );
    expect(view.checkToolPermission('bash', { command: 'ls' })).toBe(true);
  });

  it('工具级 deny 拦全部输入；inputFingerprint 规则不降级为工具级', () => {
    let rules: PermissionRule[] = [denyRule('bash')];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const toolLevel = new SecurityPermissionView(true, 0);
    expect(toolLevel.checkToolPermission('bash', { command: 'ls' })).toBe(
      false
    );
    disposeSource();

    rules = [{ ...denyRule('bash'), inputFingerprint: 'fp-123' }];
    disposeSource = setMainPermissionRuleSource(() => rules);
    const fingerprinted = new SecurityPermissionView(true, 0);
    expect(
      fingerprinted.checkToolPermission('bash', { command: 'ls' })
    ).toBe(true);
    expect(
      fingerprinted.checkToolPermission('bash', { command: 'cat a' })
    ).toBe(true);
  });
});
