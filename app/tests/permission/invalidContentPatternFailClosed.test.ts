/**
 * 非法 contentPattern 正则 fail-closed 与写入校验回归（issue #446）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isRuleMatch,
  PermissionBehavior,
  PermissionRuleSource,
  type PermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';
import { RuleManager } from '@openliri/infra/permission/RuleManager';
import {
  addRuleChecked,
  importRulesChecked,
  updateRuleChecked,
} from '@openliri/infra/permission/manager/ruleCrud';
import { SecurityPermissionView } from '@openliri/infra/security';
import { setMainPermissionRuleSource } from '@openliri/infra/security/permissionRuleSource';

const tmpDirs: string[] = [];
let disposeSource: (() => void) | null = null;

afterEach(() => {
  disposeSource?.();
  disposeSource = null;
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeRule(
  behavior: PermissionBehavior,
  contentPattern = '['
): PermissionRule {
  return {
    id: `rule-${behavior}`,
    behavior,
    toolName: 'bash',
    contentPattern,
    source: PermissionRuleSource.RULE_STORE,
    priority: 1,
    createdAt: new Date('2026-12-27T00:00:00Z'),
    updatedAt: new Date('2026-12-27T00:00:00Z'),
  };
}

describe('非法 contentPattern 正则 fail-closed（issue #446）', () => {
  it('isRuleMatch：非法正则 deny 命中拦截，allow/ask 不命中', () => {
    expect(
      isRuleMatch(makeRule(PermissionBehavior.DENY), 'bash', {
        command: 'rm -rf /',
      })
    ).toBe(true);
    expect(
      isRuleMatch(makeRule(PermissionBehavior.ALLOW), 'bash', {
        command: 'rm -rf /',
      })
    ).toBe(false);
    expect(
      isRuleMatch(makeRule(PermissionBehavior.ASK), 'bash', {
        command: 'rm -rf /',
      })
    ).toBe(false);
  });

  it('SecurityPermissionView 非法正则 deny 规则拒绝工具调用', () => {
    disposeSource = setMainPermissionRuleSource(() => [
      makeRule(PermissionBehavior.DENY),
    ]);
    const view = new SecurityPermissionView(true, 0);
    expect(view.checkToolPermission('bash', { command: 'ls' })).toBe(false);
  });

  it('add/update/import 拒绝非法正则且不写入', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-invalid-regex-'));
    tmpDirs.push(dir);
    const manager = new RuleManager();
    manager.setRuleSource(join(dir, 'tool_rules.json'));
    manager.loadRules();

    const added = addRuleChecked(manager, {
      behavior: PermissionBehavior.DENY,
      toolName: 'bash',
      contentPattern: '[',
    });
    expect(added).toMatchObject({ ok: false, code: 'invalid' });
    expect(manager.getRules()).toEqual([]);

    const valid = addRuleChecked(manager, {
      behavior: PermissionBehavior.DENY,
      toolName: 'bash',
      contentPattern: '^git ',
    });
    if (!valid.ok) throw new Error('seed failed');

    const updated = updateRuleChecked(manager, valid.rule.id, {
      contentPattern: '(',
    });
    expect(updated).toMatchObject({ ok: false, code: 'invalid' });
    expect(
      manager.getRules().find((rule) => rule.id === valid.rule.id)
        ?.contentPattern
    ).toBe('^git ');

    const imported = importRulesChecked(manager, [
      { behavior: 'deny', toolName: 'file_read', contentPattern: '[' },
    ]);
    expect(imported).toMatchObject({
      ok: false,
      code: 'invalid',
      index: 0,
    });
    expect(manager.getRules()).toHaveLength(1);
  });
});
