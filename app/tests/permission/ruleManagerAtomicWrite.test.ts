/**
 * RuleManager tool_rules.json 原子写与失败传播回归（issue #201）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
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

function makeRule(id: string, toolName: string): PermissionRule {
  return {
    id,
    behavior: PermissionBehavior.ALLOW,
    toolName,
    source: PermissionRuleSource.RULE_STORE,
    priority: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('RuleManager 原子写与失败传播（issue #201）', () => {
  it('rename 失败时 saveRules/addRule 抛错、原文件不变、无临时残留且内存不脏', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-rule-atomic-'));
    tmpDirs.push(dir);
    const ruleFile = join(dir, 'tool_rules.json');
    const manager = new RuleManager();
    manager.setRuleSource(ruleFile);
    manager.loadRules();

    const rule1 = makeRule('r1', 'bash');
    const rule2 = makeRule('r2', 'file_read');
    manager.addRule(rule1);
    const original = readFileSync(ruleFile, 'utf8');

    const renameSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename-fail');
    });
    try {
      expect(() => manager.saveRules([rule1, rule2])).toThrow();
      expect(readFileSync(ruleFile, 'utf8')).toBe(original);
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
        []
      );

      expect(() => manager.addRule(rule2)).toThrow();
      expect(readFileSync(ruleFile, 'utf8')).toBe(original);
      expect(manager.getRules().map((rule) => rule.id)).toEqual(['r1']);
    } finally {
      renameSpy.mockRestore();
    }

    manager.addRule(rule2);
    expect(
      manager
        .getRules()
        .map((rule) => rule.id)
        .sort()
    ).toEqual(['r1', 'r2']);
    expect(readFileSync(ruleFile, 'utf8')).toContain('r2');
  });
});
