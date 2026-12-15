// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 模块管理模块入口文件
 * 统一导出所有模块管理相关功能
 *
 * ⚠️ 2026-10-06 注释订正（P2-8 ② D 类消歧）：原文写「请使用 `ModuleRegistry.bootstrap()`
 * 替代 `quickInitialize()`」—— **`quickInitialize()` 早已不存在**（桶内现导出
 * `moduleInitializer` / `initializeModules` 等）。方向仍成立：**新代码优先使用
 * `moduleRegistry` / `ModuleInitializer` 的显式 API**，而非从本桶取便利导出。
 * 本桶**仍有生产消费者**（`tools/DependencyGraphScanner.ts` 取
 * `MODULE_DEFINITIONS` / `MODULE_INITIALIZATION_ORDER`）⇒ **保留（非死码）**。
 */

import { moduleInitializer } from './ModuleInitializer';

// 导出模块注册表
export type { ModuleDefinition } from './ModuleRegistry';
export { ModuleCategory, moduleRegistry } from './ModuleRegistry';

// CD05（2026-11-20）：`ImportManager`（`importManager` / `importModule` / `importFromRegistry`）已删除 ——
// CD01–CD04 取证为零运行时消费者（仅本 barrel 转出），两步走：先摘出口（`e8be03615`）观察通过，
// 再删实现体。回滚：`git revert` 对应提交即可复原。

// 导出模块定义
export {
  MODULE_DEFINITIONS,
  MODULE_INITIALIZATION_ORDER,
  getModuleDefinition,
  getAllModuleDefinitions,
} from './ModuleDefinitions';

// 导出内置模块描述符投影（A6-4；供 PluginHost 影子登记/观察消费）
export { createBuiltinModuleDescriptors } from './builtinModulePlugins';
export type { UnifiedLifecycleDescriptor } from './lifecycleDescriptor';

// 导出模块初始化器
export {
  moduleInitializer,
  initializeModules,
  destroyModules,
  checkModuleInitialization,
} from './ModuleInitializer';

// A6-4-4：首批切换至 PluginHost 生命周期执行的模块清单与端口
export {
  BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES,
  BUILTIN_MODULE_PLUGIN_HOST_SWITCHED_MODULE_IDS,
  isBuiltinModulePluginHostManaged,
} from './builtinModulePluginHostSwitch';
export {
  registerBuiltinModuleLifecyclePort,
  resolveBuiltinModuleLifecyclePort,
} from './builtinModuleLifecyclePort';
export type { BuiltinModuleLifecyclePort } from './builtinModuleLifecyclePort';

// 导出按需加载方法（别名，方便使用）
export const requestOnDemandModule = (moduleId: string) =>
  moduleInitializer.requestOnDemandModule(moduleId);

// 导出延迟加载基础设施（A4-4-3：纯调度查询已删除，调度声明见定义层 schedule）
export {
  ModuleLoadPriority,
  DynamicLoadMode,
  DeferredLoader,
  deferredLoader,
  requestModule,
  hasDynamicImport,
} from '@openliri/kernel/LazyModuleStrategy';
