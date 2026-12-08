/**
 * 插件运行时测试装配（2026-12-08 迁包配套）。
 *
 * 插件运行时已迁 `@openliri/plugins`，工具侧能力由 app 注入端口；
 * 直接测宿主/加载器行为前需注册真实 app 实现（进程内测试等价于启动装配）。
 */
import { registerPluginToolRuntimeProvider } from '@openliri/plugins/host/pluginToolRuntimePort';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { isKnownToolCategory } from '../../src/tools/toolCategories';
import {
  registerRuntimeToolMeta,
  unregisterRuntimeToolMeta,
} from '../../src/tools/runtimeToolMeta';

registerPluginToolRuntimeProvider({
  getToolRegistry,
  isKnownToolCategory,
  registerRuntimeToolMeta,
  unregisterRuntimeToolMeta,
});
