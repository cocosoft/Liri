/**
 * 内置插件目录（A6-4-2）
 *
 * 8 条内置插件分类为：
 * - 模块承载（3）：`buddy` / `monitoring` / `media`，元数据从 `MODULE_DEFINITIONS` 单一真源派生；
 * - 插件独立（5）：`canvas` / `help` / `settings` / `status` / `welcome`，无同名模块定义。
 *
 * 诚实边界：本轮只收敛元数据来源与分类，不删除 `bundled/*Plugin.ts` 包装类
 * （`SettingsPlugin.ts` / `MediaPlugin.ts` 仍被架构基线/证据台账引用；删除须另走 CD01–CD06）。
 */
import { MODULE_DEFINITIONS } from '@modules/modules';

/** 内置插件条目（`moduleBacked` 标识是否由 MODULE_DEFINITIONS 承载） */
export interface BundledPlugin {
  name: string;
  version: string;
  description: string;
  entryPoint: string;
  enabled: boolean;
  builtin: boolean;
  moduleBacked: boolean;
}

/** 内置插件配置 */
export interface BundledPluginConfig {
  dir: string;
  autoEnable: boolean;
}

/** 模块承载条目的映射（id + 兼容入口点；名称/版本/描述来自 MODULE_DEFINITIONS） */
export interface ModuleBackedBundledBinding {
  moduleId: string;
  entryPoint: string;
}

/** 模块承载的 3 条内置条目（A6-4-2 分类） */
export const MODULE_BACKED_BUNDLED_PLUGINS: readonly ModuleBackedBundledBinding[] =
  [
    { moduleId: 'buddy', entryPoint: 'bundled/BuddyPlugin.js' },
    { moduleId: 'monitoring', entryPoint: 'bundled/MonitoringPlugin.js' },
    { moduleId: 'media', entryPoint: 'bundled/MediaPlugin.js' },
  ];

/** 无同名模块定义的插件独立条目（5 条） */
export type PluginOnlyBundledEntry = Omit<
  BundledPlugin,
  'enabled' | 'builtin' | 'moduleBacked'
>;

export const PLUGIN_ONLY_BUNDLED_PLUGINS: readonly PluginOnlyBundledEntry[] = [
  {
    name: 'canvas',
    version: '1.0.0',
    description: '画布工具模块插件（阶段4推广，工具类模块插件化）',
    entryPoint: 'bundled/CanvasToolPlugin.js',
  },
  {
    name: 'help',
    version: '1.0.0',
    description: '帮助信息插件',
    entryPoint: 'bundled/HelpPlugin.js',
  },
  {
    name: 'settings',
    version: '1.0.0',
    description: '设置管理插件',
    entryPoint: 'bundled/SettingsPlugin.js',
  },
  {
    name: 'status',
    version: '1.0.0',
    description: '系统状态监控插件',
    entryPoint: 'bundled/StatusPlugin.js',
  },
  {
    name: 'welcome',
    version: '1.0.0',
    description: '欢迎引导插件',
    entryPoint: 'bundled/WelcomePlugin.js',
  },
];

/**
 * 生成内置插件目录（模块承载条目从定义表派生，插件独立条目保持静态清单）
 */
export function createBundledPluginCatalog(
  autoEnable: boolean
): BundledPlugin[] {
  const moduleBacked = MODULE_BACKED_BUNDLED_PLUGINS.map(
    ({ moduleId, entryPoint }) => {
      const definition = MODULE_DEFINITIONS[moduleId];
      if (!definition) {
        throw new Error(
          `模块承载的内置插件缺少模块定义: ${moduleId}（请检查 MODULE_DEFINITIONS）`
        );
      }
      return {
        name: moduleId,
        version: definition.version,
        description: definition.description,
        entryPoint,
        enabled: autoEnable,
        builtin: true,
        moduleBacked: true,
      };
    }
  );

  const pluginOnly = PLUGIN_ONLY_BUNDLED_PLUGINS.map((plugin) => ({
    ...plugin,
    enabled: autoEnable,
    builtin: true,
    moduleBacked: false,
  }));

  return [...moduleBacked, ...pluginOnly];
}
