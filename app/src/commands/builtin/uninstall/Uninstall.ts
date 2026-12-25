/**
 * Uninstall 命令实现
 *
 * 止血修复（2026-12-25）：CLI `/uninstall` 尚未接入真实组件管理器（插件/技能/工具/
 * 主题/Agent 的安装清单与删除接口），此前 `getInstalledItems()` 恒返回空、卸载方法
 * 恒返回 true，存在“假成功/空实现”。在真实接线完成前明确拒绝并引导到管理页面，
 * 不再伪造成功结果。
 */
import type { CommandContext, CommandResult } from '@modules/commands';

interface UninstallTarget {
  type: 'plugin' | 'skill' | 'tool' | 'theme' | 'agent';
  name: string;
}

const VALID_TYPES: ReadonlyArray<UninstallTarget['type']> = [
  'plugin',
  'skill',
  'tool',
  'theme',
  'agent',
];

const TYPE_LABELS: Record<UninstallTarget['type'], string> = {
  plugin: '插件',
  skill: '技能',
  tool: '工具',
  theme: '主题',
  agent: 'Agent',
};

const uninstallCommand = {
  async execute(
    args: string,
    _context: CommandContext
  ): Promise<CommandResult> {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const subcommand = parts[0]?.toLowerCase() || '';
    if (
      !subcommand ||
      subcommand === 'help' ||
      subcommand === '--help' ||
      subcommand === '-h'
    ) {
      return this.showHelp();
    }

    const target = this.parseTarget(parts);
    if (!target) {
      return {
        success: false,
        type: 'text',
        message: [
          '无法解析卸载目标。',
          '',
          '用法: /uninstall <类型> <名称>',
          '类型: plugin, skill, tool, theme, agent',
          '',
          '使用 /uninstall help 获取详细帮助。',
        ].join('\n'),
      };
    }

    return {
      success: false,
      type: 'text',
      message: [
        `❌ 暂不支持通过 /uninstall 卸载${TYPE_LABELS[target.type]}: ${target.name}`,
        '',
        '原因: CLI 卸载入口尚未接入真实组件管理器（为避免假成功，明确拒绝）。',
        '请改用: 设置/工作台 → 插件市场、技能管理（/skills）或对应管理页面。',
      ].join('\n'),
    };
  },

  parseTarget(parts: string[]): UninstallTarget | null {
    const type = parts[0]?.toLowerCase();
    if (!VALID_TYPES.includes(type as UninstallTarget['type'])) {
      return null;
    }
    const name = parts.slice(1).join(' ').trim();
    if (!name) return null;
    return { type: type as UninstallTarget['type'], name };
  },

  showHelp(): CommandResult {
    return {
      success: true,
      type: 'text',
      message: [
        'Uninstall 卸载命令使用帮助',
        '',
        '用法:',
        '  /uninstall <类型> <名称>',
        '',
        '类型:',
        '  plugin  - 插件',
        '  skill   - 技能',
        '  tool    - 工具',
        '  theme   - 主题',
        '  agent   - Agent',
        '',
        '说明（2026-12-25 现状）:',
        '  CLI /uninstall 尚未接入真实组件管理器；执行卸载会明确返回失败并引导到管理页面，',
        '  不再返回假成功。待真实卸载接口接线后更新本帮助。',
      ].join('\n'),
    };
  },
};

export default uninstallCommand;
