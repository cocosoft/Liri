/**
 * RuleManager loadRules 删除/损坏重载回归（issue #389）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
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

function setup(): { file: string; manager: RuleManager } {
  const dir = mkdtempSync(join(tmpdir(), 'liri-rule-reload-'));
  tmpDirs.push(dir);
  const file = join(dir, 'tool_rules.json');
  const manager = new RuleManager();
  manager.setRuleSource(file);
  manager.loadRules();
  manager.addRule(makeRule('r1', 'bash'));
  return { file, manager };
}

describe('RuleManager 删除/损坏重载（issue #389）', () => {
  it('文件被删除后 loadRules 清空内存规则', () => {
    const { file, manager } = setup();
    expect(manager.getRules()).toHaveLength(1);

    rmSync(file, { force: true });
    manager.loadRules();
    expect(manager.getRules()).toEqual([]);
  });

  it('非数组 JSON 规则文件 fail-closed 且不污染内存（issue #553）', () => {
    const { file, manager } = setup();
    writeFileSync(file, '{}');
    manager.loadRules();
    expect(manager.getRules()).toEqual([]);

    manager.addRule(makeRule('r2', 'file_read'));
    expect(readFileSync(file, 'utf8')).toBe('{}');

    writeFileSync(file, '"x"');
    manager.loadRules();
    expect(manager.getRules()).toEqual([]);

    writeFileSync(
      file,
      JSON.stringify([makeRule('r3', 'bash')], null, 2)
    );
    manager.loadRules();
    expect(manager.getRules().map((rule) => rule.id)).toEqual(['r3']);
  });

  it('数组内元素畸形规则 fail-closed 且不污染内存（issue #580）', () => {
    const { file, manager } = setup();
    for (const payload of ['[null]', '[1]', '[{}]']) {
      writeFileSync(file, payload);
      manager.loadRules();
      expect(manager.getRules()).toEqual([]);
      manager.addRule(makeRule('r-add', 'bash'));
      expect(readFileSync(file, 'utf8')).toBe(payload);
    }
    writeFileSync(
      file,
      JSON.stringify([makeRule('r-ok', 'bash')], null, 2)
    );
    manager.loadRules();
    expect(manager.getRules().map((rule) => rule.id)).toEqual(['r-ok']);
  });

  it('非法 behavior 枚举规则 fail-closed（issue #1145）', () => {
    const { file, manager } = setup();
    for (const bad of ['deny ', 'bogus']) {
      const payload = JSON.stringify([
        { ...makeRule('r-bad', 'bash'), behavior: bad },
      ]);
      writeFileSync(file, payload);
      manager.loadRules();
      expect(manager.getRules()).toEqual([]);
      manager.addRule(makeRule('r-add2', 'file_read'));
      expect(readFileSync(file, 'utf8')).toBe(payload);
    }
    writeFileSync(file, JSON.stringify([makeRule('r-ok2', 'bash')]));
    manager.loadRules();
    expect(manager.getRules().map((rule) => rule.id)).toEqual(['r-ok2']);
  });

  it('文件损坏后清空内存并拒绝覆盖写；修复后可恢复', () => {
    const { file, manager } = setup();
    writeFileSync(file, '{bad');
    manager.loadRules();
    expect(manager.getRules()).toEqual([]);

    manager.addRule(makeRule('r2', 'file_read'));
    expect(readFileSync(file, 'utf8')).toBe('{bad');

    writeFileSync(
      file,
      JSON.stringify([makeRule('r3', 'bash')], null, 2)
    );
    manager.loadRules();
    expect(manager.getRules().map((rule) => rule.id)).toEqual(['r3']);
  });
});
