/**
 * RuleManager.getRules 不可变拷贝回归（issue #1017）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RuleManager } from '@openliri/infra/permission/RuleManager';
import {
  PermissionBehavior,
  PermissionRuleSource,
  type PermissionRule,
} from '@openliri/infra/permission/types/PermissionRule';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeRule(): PermissionRule {
  return {
    id: 'rule-allow-git',
    behavior: PermissionBehavior.ALLOW,
    toolName: 'bash',
    contentPattern: '^git ',
    source: PermissionRuleSource.RULE_STORE,
    priority: 1,
    createdAt: new Date('2026-12-27T00:00:00Z'),
    updatedAt: new Date('2026-12-27T00:00:00Z'),
  };
}

describe('RuleManager.getRules 不可变拷贝（issue #1017）', () => {
  it('addRule 入参、getRuleById 与 loadRules 返回值均隔离拷贝（issue #1171）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-rule-refs-'));
    tmpDirs.push(dir);
    const file = join(dir, 'tool_rules.json');
    const manager = new RuleManager();
    manager.setRuleSource(file);
    manager.loadRules();

    const input = makeRule();
    input.id = 'rule-ref';
    manager.addRule(input);
    input.behavior = PermissionBehavior.DENY;
    input.contentPattern = '^rm ';
    input.priority = 999;
    expect(manager.getRuleById('rule-ref')?.behavior).toBe(
      PermissionBehavior.ALLOW
    );
    expect(manager.getRuleById('rule-ref')?.contentPattern).toBe('^git ');

    const byId = manager.getRuleById('rule-ref');
    if (!byId) throw new Error('rule missing');
    byId.behavior = PermissionBehavior.DENY;
    byId.contentPattern = '^rm ';
    expect(manager.getRuleById('rule-ref')?.behavior).toBe(
      PermissionBehavior.ALLOW
    );
    expect(manager.getRuleById('rule-ref')?.contentPattern).toBe('^git ');

    const loaded = manager.loadRules();
    loaded[0]!.behavior = PermissionBehavior.DENY;
    loaded.push({ ...makeRule(), id: 'extra-rule' });
    const fresh = manager.getRules();
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.behavior).toBe(PermissionBehavior.ALLOW);
    expect(fresh[0]!.contentPattern).toBe('^git ');
  });

  it('修改 getRules 返回值不影响内部规则与磁盘', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-rule-getrules-'));
    tmpDirs.push(dir);
    const file = join(dir, 'tool_rules.json');
    const manager = new RuleManager();
    manager.setRuleSource(file);
    manager.loadRules();
    manager.addRule(makeRule());
    const diskBefore = readFileSync(file, 'utf8');

    const rules = manager.getRules();
    expect(rules).toHaveLength(1);
    rules[0]!.behavior = PermissionBehavior.DENY;
    rules[0]!.contentPattern = '^rm ';
    rules[0]!.priority = 999;

    const fresh = manager.getRules();
    expect(fresh[0]!.behavior).toBe(PermissionBehavior.ALLOW);
    expect(fresh[0]!.contentPattern).toBe('^git ');
    expect(fresh[0]!.priority).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(diskBefore);
  });
});
