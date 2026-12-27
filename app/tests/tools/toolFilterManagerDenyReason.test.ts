import { describe, expect, it } from 'bun:test';

import { ToolFilterManager } from '../../src/tools/ToolFilterManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';

function makeTool(name: string): never {
  return {
    name,
    aliases: [],
    getInfo: () => ({
      name,
      description: '',
      params: [],
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
    }),
    isEnabled: () => true,
    isReadOnly: () => false,
    isConcurrencySafe: () => false,
  } as never;
}

describe('ToolFilterManager.getDenyRuleReason 禁用规则', () => {
  it('禁用规则在前匹配时 reason 仍来自启用规则', () => {
    const registry = new ToolRegistry();
    const filter = new ToolFilterManager(registry);
    registry.registerTool(makeTool('secret_tool'));

    filter.addDenyRule({
      name: 'disabled_rule',
      pattern: '*',
      reason: 'disabled reason',
      enabled: false,
    });
    filter.addDenyRule({
      name: 'enabled_rule',
      pattern: 'secret_*',
      reason: 'enabled reason',
    });

    const result = filter.getFilteredTools();
    expect(result.tools.map((tool) => tool.name)).not.toContain('secret_tool');
    expect(result.filteredTools).toHaveLength(1);
    expect(result.filteredTools[0]?.reason).toBe('enabled reason');
  });

  it('仅禁用规则匹配时工具不被过滤', () => {
    const registry = new ToolRegistry();
    const filter = new ToolFilterManager(registry);
    registry.registerTool(makeTool('public_tool'));

    filter.addDenyRule({
      name: 'disabled_public',
      pattern: 'public_*',
      reason: 'disabled reason',
      enabled: false,
    });

    const result = filter.getFilteredTools();
    expect(result.tools.map((tool) => tool.name)).toContain('public_tool');
    expect(result.filteredTools).toEqual([]);
  });

  it('启用规则无 reason 时使用默认文案', () => {
    const registry = new ToolRegistry();
    const filter = new ToolFilterManager(registry);
    registry.registerTool(makeTool('secret_tool'));

    filter.addDenyRule({
      name: 'rule-x',
      pattern: 'secret_*',
    });

    const result = filter.getFilteredTools();
    expect(result.filteredTools[0]?.reason).toBe('Denied by rule: rule-x');
  });
});
