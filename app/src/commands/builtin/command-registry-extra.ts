import type { Command } from '@modules/commands';
/**
 * 统一 loader：动态导入实现模块并整体返回 default（m.default 模式）
 * 对应 Phase 2 归集的特殊命令模式：load: () => import('./X.js').then((m) => m.default)
 */
export function loadDefault(modulePath: string): Command['load'] {
  return async () => (await import(modulePath)).default;
}

/** 成功轨迹 → SOP 草案（D10，2026-11-14）：蒸馏只产草案，批准才写技能 */
export const sopCommand: Command = {
  type: 'local',
  name: 'sop',
  description: '成功轨迹 → SOP 草案（人工批准后才注册为技能）',
  aliases: ['sops', 'sopdraft'],
  argumentHint:
    '[list] [distill [n]] [show <id>] [approve <id>] [reject <id> [原因]] [observe <id> [天数]] [stats]',
  load: loadDefault('./sop/Sop.js'),
};

/** 学习候选（M1，2026-11-15）：低分轮归因 → 候选台账；只读 + 拒绝，不产生行为变更 */
export const learnCommand: Command = {
  type: 'local',
  name: 'learn',
  description: '学习候选（低分轮归因；M1 只读，无 approve）',
  aliases: ['learning'],
  argumentHint:
    '[list] [scan [会话数]] [show <id>] [reject <id> [原因]] [stats]',
  load: loadDefault('./learn/Learn.js'),
};

/** 教训台账（P0，2026-12-07）：候选 → 教训草稿；只落库不注入 */
export const lessonCommand: Command = {
  type: 'local',
  name: 'lesson',
  description: '教训台账（P0：只落库不注入）',
  aliases: ['lessons'],
  argumentHint:
    '[list] [scan [会话数]] [show <id>] [set <id> --correction "…"] [enable <id>] [disable <id>] [delete <id>]',
  load: loadDefault('./lesson/Lesson.js'),
};

/** 编排模式决策只读统计（2026-11-15）：`verify` 意图命中会话数 = 登记表 §2 #11 判据① */
export const patternsCommand: Command = {
  type: 'local',
  name: 'patterns',
  description: '编排模式决策统计（只读；判据①：verify 意图命中会话数）',
  aliases: ['pattern'],
  argumentHint: '[stats [会话数]] [help]',
  load: loadDefault('./patterns/Patterns.js'),
};

/** 入手指引 */
export const onboardCommand: Command = {
  type: 'local',
  name: 'onboard',
  description: '应用入手指引和新手向导（启动配置向导/查看状态/快速入门）',
  aliases: ['welcome', 'setup', 'getting-started'],
  argumentHint: '[status|reset|skip|quick|model|soul|channel|help]',
  load: loadDefault('./onboard/Onboard.js'),
};

/** 权限管理 */
export const permissionsCommand: Command = {
  type: 'local',
  name: 'permissions',
  description: '权限管理（权限模式切换、规则管理、细粒度控制）',
  aliases: ['perm', 'auth', 'permission'],
  argumentHint:
    '[list|show|grant|revoke|status|mode|rules|add|remove|resource|role|user|help]',
  load: loadDefault('./permissions/Permissions.js'),
};

/** 插件管理 */
export const pluginsCommand: Command = {
  type: 'local',
  name: 'plugins',
  description: '插件管理和状态查看（列出插件、查看状态和连接测试）',
  aliases: ['plugin', 'extensions'],
  argumentHint:
    '[--list|-l] [--status|-s] [--test|-t] [status] [--json] [help]',
  load: loadDefault('./plugins/Plugins.js'),
};

/** 模型定价 */
export const pricingCommand: Command = {
  type: 'local',
  name: 'pricing',
  description: '查看和管理模型定价',
  aliases: ['prices', 'model-pricing'],
  argumentHint: '[list|set|sync|reset|help] [--model=] [--json] [--source=]',
  load: loadDefault('./pricing/Pricing.js'),
};

/** 任务管理 */
export const tasksCommand: Command = {
  type: 'local',
  name: 'tasks',
  description: '任务管理与跟踪（创建/查看/完成/删除/统计）',
  aliases: ['task', 'todo', 'todos'],
  argumentHint: '[list|add|done|delete|priority|stats|<ID>|help]',
  load: loadDefault('../../tasks/tasks.js'),
};

/** 思考回放动画 */
export const thinkbackPlayCommand: Command = {
  type: 'local',
  name: 'thinkback-play',
  description: '回放思考过程动画',
  aliases: [],
  argumentHint: '<思考记录ID>',
  load: loadDefault('./thinkback-play/ThinkbackPlay.js'),
};

/** Token 统计 */
export const tokensCommand: Command = {
  type: 'local',
  name: 'tokens',
  description: '显示 Token 使用统计',
  aliases: ['token-stats'],
  argumentHint: '[--breakdown|-b|--json|--reset|help]',
  load: loadDefault('./tokens/Tokens.js'),
};

/** 卸载组件 */
export const uninstallCommand: Command = {
  type: 'local',
  name: 'uninstall',
  description: '卸载组件（插件、技能、工具、主题、Agent等）',
  aliases: ['remove', 'delete-component'],
  argumentHint: '<类型> <名称> [--confirm|--force|help]',
  load: loadDefault('./uninstall/Uninstall.js'),
};

/** 使用统计 */
export const usageCommand: Command = {
  type: 'local',
  name: 'usage',
  description: '显示详细的使用统计和趋势分析',
  aliases: ['statistics', 'usage-stats'],
  argumentHint:
    '[--trends|-t] [--commands|-c] [--tools|-o] [--behavior|-b] [--performance|-p] [status] [--json] [help]',
  load: loadDefault('./usage/Usage.js'),
};
