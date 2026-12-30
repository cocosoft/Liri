/** 第 4 轮小修复回归：#2007 #2008 #2021 #2024 */
import { describe, expect, it } from 'bun:test';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '@modules/tool/ToolRegistry';
import { CommandCompleter } from '../../src/cli/completion';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';

describe('第 4 轮小修复回归', () => {
  it('#2008 ToolManager.unregisterTool 未注册返回 false，已注册返回 true', () => {
    const registry = new ToolRegistry();
    const manager = new ToolManager({
      registry,
      loadBuiltinTools: false,
    });
    expect(manager.unregisterTool('not_registered')).toBe(false);
    registry.registerTool({ name: 'x', aliases: [] } as never);
    expect(manager.unregisterTool('x')).toBe(true);
    expect(registry.getTool('x')).toBeUndefined();
  });

  it('#2007 CLI CommandCompleter 命令/子命令大小写不敏感', () => {
    const completer = new CommandCompleter();
    completer.addSubcommand('git', {
      value: 'status',
      label: 'status',
      description: 'status',
    });
    expect(completer.complete('GIT st').map((i) => i.value)).toEqual([
      'status',
    ]);
    expect(completer.getSubcommands('GIT').map((i) => i.value)).toEqual([
      'status',
    ]);
    expect(completer.getSubcommands('Memory').length).toBeGreaterThan(0);
  });

  it('#2021 AgentTool.validateInput 拒绝纯空白 description/prompt', () => {
    const tool = new AgentTool();
    expect(
      tool.validateInput({ description: '   ', prompt: '   ' }).result
    ).toBe(false);
    expect(
      tool.validateInput({ description: 'ok', prompt: '   ' }).result
    ).toBe(false);
  });
});
