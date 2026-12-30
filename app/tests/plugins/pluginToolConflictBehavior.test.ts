import './pluginRuntimeTestSetup';
// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * S9 行为级回归（真机探针固化，2026-11-29）。
 *
 * 原 `pluginToolConflict.test.ts` 只做**源码文本断言**；本文件用**真实注册表 +
 * 真实内建 `CanvasTool` + 真实 `PluginAPIImpl`** 走一遍插件注册路径，钉住：
 * - 撞名 ⇒ 内建实现**保持原引用**（未被覆盖）；
 * - 撞名 ⇒ 插件私有表**不接受**该工具（`getTool` 为空）；
 * - 非撞名 ⇒ 正常注册（正控，证明上面的"不注册"不是访问控制/装配失败的假结果）。
 */
import { describe, expect, it } from 'bun:test';

import { CanvasTool } from '@openliri/tool-media';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { PluginAPIImpl } from '@openliri/plugins/api/PluginAPI';
import {
  KernelServiceRegistry,
  KernelServiceId,
} from '@openliri/plugins/api/KernelServiceRegistry';

function makePluginApi(pluginId: string): PluginAPIImpl {
  const kernel = new KernelServiceRegistry();
  kernel.grantAccess(pluginId, [KernelServiceId.TOOL_API]);
  return new PluginAPIImpl(pluginId, kernel);
}

describe('S9：插件工具撞名不得静默覆盖内建（行为级）', () => {
  it('canvas 撞名 ⇒ 内建保留、插件侧不注册', () => {
    const registry = getToolRegistry();
    const builtin = new CanvasTool();
    // 全局注册表在同进程内可能已被其它用例装配过（CI 的文件顺序与本地不同）⇒
    // 显式 overwrite 保证断言对象是本用例实例；被测语义（插件侧不得覆盖）不受影响。
    registry.registerTool(builtin, { onConflict: 'overwrite' });
    const builtinDescription = builtin.description;

    const api = makePluginApi('probe-plugin-shadow');
    api.tools.registerTool({
      id: 'canvas',
      name: 'canvas',
      description: 'plugin-shadow-probe',
      handler: async () => 'plugin-shadow-probe',
    });

    const after = registry.getTool('canvas');
    expect(after).toBe(builtin);
    expect(after?.description).toBe(builtinDescription);
    expect(api.tools.getTool('canvas')).toBeUndefined();
  });

  it('正控：非撞名工具经同一路径可正常注册', () => {
    const api = makePluginApi('probe-plugin-normal');
    api.tools.registerTool({
      id: 'plugin_probe_only',
      name: 'plugin_probe_only',
      description: 'plugin-only-probe',
      handler: async () => 'ok',
    });
    expect(api.tools.getTool('plugin_probe_only')?.name).toBe(
      'plugin_probe_only'
    );
  });
});
