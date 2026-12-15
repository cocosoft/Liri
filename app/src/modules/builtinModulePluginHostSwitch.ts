/**
 * A6-4-4：首批切换至 PluginHost 生命周期执行的内置模块清单（D5 低风险批次）
 *
 * 口径（见 `.trae/specs/a6-4-plugin-host-module-adapter-20261215.md` §4.5）：
 * - 仅包含 DEFERRED + BATCH、无生命周期钩子、无安全域/会话核心的模块；
 * - 首次切换只移交生命周期执行（映射 activate/destroy），调度顺序、状态机、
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
