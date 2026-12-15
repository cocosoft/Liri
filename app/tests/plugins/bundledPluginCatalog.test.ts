/**
 * A6-4-2 bundled 8 条目分类与元数据收敛测试
 *
 * 锁定：
 * - 8 条内置插件分为 3 条模块承载（buddy/monitoring/media）+ 5 条插件独立
 *   （canvas/help/settings/status/welcome）；
 * - 模块承载条目的版本/描述从 `MODULE_DEFINITIONS` 单一真源派生；
 * - `BundledPluginManager.scan()` 消费分类目录，不再内联 8 条硬编码元数据。
 */
import { describe, expect, it } from 'bun:test';
import { MODULE_DEFINITIONS } from '../../src/modules/ModuleDefinitions';
import { BundledPluginManager } from '../../src/plugins/bundled/BundledPluginManager';
import {
  MODULE_BACKED_BUNDLED_PLUGINS,
  PLUGIN_ONLY_BUNDLED_PLUGINS,
  createBundledPluginCatalog,
} from '../../src/plugins/bundled/bundledPluginCatalog';

describe('A6-4-2 bundled 条目分类与单一真源派生', () => {
  it('8 条分类：3 模块承载 + 5 插件独立，名称唯一且映射清晰', () => {
    const catalog = createBundledPluginCatalog(true);

    expect(catalog.length).toBe(8);
    expect(new Set(catalog.map((plugin) => plugin.name)).size).toBe(8);

    const moduleBacked = catalog.filter((plugin) => plugin.moduleBacked);
    const pluginOnly = catalog.filter((plugin) => !plugin.moduleBacked);

    expect(moduleBacked.map((plugin) => plugin.name).sort()).toEqual([
      'buddy',
      'media',
      'monitoring',
    ]);
    expect(pluginOnly.map((plugin) => plugin.name).sort()).toEqual([
      'canvas',
      'help',
      'settings',
      'status',
      'welcome',
    ]);
    expect(MODULE_BACKED_BUNDLED_PLUGINS.length).toBe(3);
    expect(PLUGIN_ONLY_BUNDLED_PLUGINS.length).toBe(5);
  });

  it('模块承载条目的版本/描述来自 MODULE_DEFINITIONS；插件独立条目无同名模块定义', () => {
    const catalog = createBundledPluginCatalog(false);

    for (const binding of MODULE_BACKED_BUNDLED_PLUGINS) {
      const definition = MODULE_DEFINITIONS[binding.moduleId];
      const entry = catalog.find((plugin) => plugin.name === binding.moduleId);

      expect(definition).toBeDefined();
      expect(entry).toBeDefined();
      expect(entry?.version).toBe(definition!.version);
      expect(entry?.description).toBe(definition!.description);
      expect(entry?.entryPoint).toBe(binding.entryPoint);
      expect(entry?.enabled).toBe(false);
      expect(entry?.builtin).toBe(true);
      expect(entry?.moduleBacked).toBe(true);
    }

    for (const plugin of PLUGIN_ONLY_BUNDLED_PLUGINS) {
      expect(MODULE_DEFINITIONS[plugin.name]).toBeUndefined();
    }
    // media 的版本以定义层为准（1.1.0），不再内联旧值 1.0.0
    expect(catalog.find((plugin) => plugin.name === 'media')?.version).toBe(
      '1.1.0'
    );
  });

  it('BundledPluginManager.scan() 消费分类目录并保持启停/统计口径', () => {
    const enabledManager = new BundledPluginManager({ autoEnable: true });
    const enabled = enabledManager.scan();
    expect(enabled.length).toBe(8);
    expect(enabledManager.getStats()).toEqual({
      total: 8,
      builtin: 8,
      enabled: 8,
    });
    expect(enabledManager.get('media')?.moduleBacked).toBe(true);
    expect(enabledManager.get('settings')?.moduleBacked).toBe(false);

    const disabledManager = new BundledPluginManager({ autoEnable: false });
    const disabled = disabledManager.scan();
    expect(disabled.length).toBe(8);
    expect(disabled.every((plugin) => !plugin.enabled)).toBe(true);
    expect(disabledManager.getStats()).toEqual({
      total: 8,
      builtin: 8,
      enabled: 0,
    });
    expect(disabledManager.enable('buddy')).toBe(true);
    expect(disabledManager.disable('buddy')).toBe(true);
  });
});
