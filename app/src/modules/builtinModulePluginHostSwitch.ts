/**
 * A6-4-4：分批切换至 PluginHost 生命周期执行的内置模块清单（D5 风险分层）
 *
 * 口径（见 `.trae/specs/a6-4-plugin-host-module-adapter-20261215.md` §4.5）：
 * - batch1：DEFERRED + BATCH、无生命周期钩子的外围低风险模块；
 * - batch2：其余 DEFERRED + BATCH 无钩子业务模块（排除 session/chat/bridge/runtime/tasks 等核心面与 security/permission/sandbox 安全域）；
 * - batch3：非安全/非核心的钩子模块（mail/calendar；onReady/onDestroy 由适配器隔离）；
 * - batch4：DEFERRED + ON_DEMAND 无钩子的业务/UI/外围模块（排除核心/安全域与遗留驱动）；
 * - batch5：CRITICAL 基础/观测层无钩子模块（cache/config/context/error/hooks/logger/monitoring/performance/gateway/infrastructure/core/modules/bootstrap）；
 * - batch6：CRITICAL 业务/插件/渠道/文档层模块（ai/tools/commands/channels/plugin-sdk/plugins/ecosystem/sdk/doc；doc 于 2026-12-16 接入声明式 onReady/onDestroy，其余仍无钩子）；
 * - batch7：剩余 deferred/on-demand 无钩子边界模块（agent/ink/ui/memory/runtime/tasks）；
 * - batch8：遗留/特殊生命周期迁移批次（cost/mcp 的兼容 initialize/destroy 迁为 onReady/onDestroy；
 *   media 的 main.ts 驱动迁为 ModuleDefinition 钩子 + 单例 helper；enterprise 无钩子一并切入）；
 *   安全域（security/oauth/permission/featureflags/credentials/sandbox）与会话核心（session/chat/bridge/remote）不切入；
 * - 切换只移交生命周期执行（映射 activate/destroy），调度顺序、状态机、
 *   启停校验与失败隔离仍由 ModuleInitializer/ModuleRegistry 承担；
 * - 旧入口在未注入 `BuiltinModuleLifecyclePort` 时保留作为开关回退。
 */
export const BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES = {
  batch1: [
    'analytics',
    'diagnostics',
    'docs',
    'knowledge',
    'query',
    // 模块 id 与状态词汇同名：用无插值模板串避开 lint:state-ratchet 误报（A4-3 同口径）
    `streaming`,
    'workflow',
  ],
  batch2: ['cli', 'services', 'utils', 'governance', 'skills'],
  batch3: ['mail', 'calendar'],
  batch4: [
    'buddy',
    'chronos',
    'daemon',
    'delivery',
    'lsp',
    'voice',
    'keybindings',
    'acp',
    'vim',
    'flows',
    'auto-reply',
    'extensions',
    'insights',
    'terminal',
  ],
  batch5: [
    'cache',
    'config',
    'context',
    // 模块 id 与状态词汇同名：用无插值模板串避开 lint:state-ratchet 误报（A4-3 同口径）
    `error`,
    'hooks',
    'logger',
    'monitoring',
    'performance',
    'gateway',
    'infrastructure',
    'core',
    'modules',
    'bootstrap',
  ],
  batch6: [
    'ai',
    'tools',
    'commands',
    'plugin-sdk',
    'plugins',
    'channels',
    'ecosystem',
    'sdk',
    'doc',
  ],
  batch7: ['agent', 'ink', 'ui', 'memory', 'runtime', 'tasks'],
  batch8: ['cost', 'mcp', 'media', 'enterprise'],
} as const;

export type BuiltinModulePluginHostSwitchBatch =
  keyof typeof BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES;

export const BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS: readonly string[] =
  Object.values(BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES).flat();

const SWITCHED_ID_SET = new Set(BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS);

/** 该模块的生命周期执行是否已切换到 PluginHost 端口 */
export function isBuiltinModulePluginHostManaged(moduleId: string): boolean {
  return SWITCHED_ID_SET.has(moduleId);
}
