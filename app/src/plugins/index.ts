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
 * 插件系统**装配**（app 侧）。
 *
 * 2026-12-08：宿主编排（PluginHost，原 1400 行 `PluginSystem`）已下沉
 * `@openliri/plugins/host/PluginHost`；本文件只保留：
 *  - 宿主端口实现：技能回退（ClawHub）与 Python 适配器；
 *    第一方内置插件轨道已于 A6-4-5 清理（模块经 `BuiltinModulePluginAdapter` 进入 PluginHost）；
 *  - 全局单例 `pluginSystem`（构造函数轻量，不创建子系统）；
 *  - 配置端口 DI 与 PluginManager 反向注入；
 *  - 对外的兼容出口（`@modules/plugins` 的公开面保持不变）。
 */

import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import {
  registerPluginConfigManagerProvider,
  registerPluginConfigSchemaProvider,
} from '@openliri/plugins/host/pluginConfigPort';
import { extractPluginConfigSchema } from '@openliri/plugins/utils/pluginConfigValues';
import { getKernelServiceRegistry } from '@openliri/plugins/api/index.js';
import { resolvePythonPluginConfig } from '@openliri/plugins/install/PythonPluginInstaller';
import { PythonPluginAdapter } from '@openliri/plugins/core/PythonPluginAdapter';
import { getLogger } from '@openliri/infra/monitoring';
import { ClawHubAdapter } from '@modules/skills/loaders/adapter/clawhub/ClawHubAdapter';
import { createPythonWorkerGuard } from './pythonWorkerGuardFactory';

const logger = getLogger('plugins:index');

/** app 侧宿主端口：技能回退 / Python 适配器；bundled 已退场（A6-4-5） */
const appHostPorts: PluginHostPorts = {
  bundled: {
    scan: () => [],
  },
  skillsFallback: {
    createFallbackLoader: () =>
      ClawHubAdapter.getInstance().createFallbackLoader(),
    attachPluginRegistry: (registry) => {
      ClawHubAdapter.getInstance().setPluginRegistry(registry);
    },
  },
  python: {
    async create(config) {
      const adapter = new PythonPluginAdapter(
        config,
        getKernelServiceRegistry(),
        createPythonWorkerGuard
      );
      await adapter.initialize();
      await adapter.activate();
      return adapter;
    },
    resolveConfig: (pluginDir) => resolvePythonPluginConfig(pluginDir),
  },
};

/** 插件系统（装配层）：构造函数轻量，不创建任何子系统 */
export class PluginSystem extends PluginHost {
  constructor(
    options: ConstructorParameters<typeof PluginHost>[0] = {},
    pluginOptions: ConstructorParameters<typeof PluginHost>[1] = {}
  ) {
    super(options, pluginOptions, appHostPorts);
  }
}

// 创建全局插件系统实例（构造函数轻量，不创建任何子系统）
export const pluginSystem = new PluginSystem();

// 配置端口 DI（2026-10-25）：把 `configManager` 的 getter 注入端口模块，
// 避免端口模块反向 `import('./index.js')` 成环（madge 连动态 import 一起算 ⇒ CI 判环）。
// 注意 getter 内部仍是**懒创建**（首次访问才 new），不违反上面的「构造函数轻量」。
registerPluginConfigManagerProvider(() => pluginSystem.getConfigManager());
registerPluginConfigSchemaProvider((pluginId) =>
  extractPluginConfigSchema(pluginSystem.getPlugin(pluginId)?.manifest)
);

// 将自身注入 PluginManager（DI 模式，避免循环依赖）
import('@openliri/plugins/managers/PluginManager')
  .then(({ setPluginSystem }) => {
    setPluginSystem(pluginSystem);
  })
  .catch((err) => {
    logger.warning('PluginManager 动态加载失败', { error: String(err) });
  });

export type {
  PluginState,
  PluginType,
  PluginMetadata,
  PluginConfig,
  LoadedPlugin,
  PluginLoaderOptions,
  PluginLoadResult,
  PluginEventType,
  PluginEvent,
} from '@openliri/plugins/types/PluginTypes';
export { default as PluginLoader } from '@openliri/plugins/core/PluginLoader';
export { default as PluginRegistry } from '@openliri/plugins/core/PluginRegistry';
export { default as PluginLifecycleManager } from '@openliri/plugins/core/PluginLifecycleManager';
export { default as PluginDependencyManager } from '@openliri/plugins/management/PluginDependencyManager';
export { default as PluginConfigManager } from '@openliri/plugins/management/PluginConfigManager';
export { default as PluginEventSystem } from '@openliri/plugins/core/PluginEventSystem';

export {
  createPluginHostBuiltinModuleLifecyclePort,
  registerPluginHostBuiltinModuleLifecyclePort,
} from './builtinModuleLifecyclePort';
export * from '@openliri/plugins/distribution';

// 2026-08-29 R03-002 收敛：utils / managers 统一出口
export { PluginSecurityScanner } from '@openliri/plugins/utils/pluginSecurityScanner';
export type {
  SecurityIssue,
  SecurityScanResult,
  DangerPattern,
  RiskLevel,
} from '@openliri/plugins/utils/pluginSecurityScanner';
// 2026-10-26：`readPluginConfig` / `writePluginConfig`（`~/.pyapp/settings.json` 的
// `plugins.{repositories,enabled,disabled}`）不再导出 —— 它既非插件配置项的事实源，
// 也已被 `PluginConfigManager` 取代（CLI `plugin-settings` 与 HTTP config 端点同口径）。
export {
  validatePluginConfig,
  mergeWithDefaults,
} from '@openliri/plugins/utils/pluginConfigSchema.js';
export type { PluginConfigSchema } from '@openliri/plugins/utils/pluginConfigSchema.js';
// 2026-10-26：插件配置项的视图 / 写入校验（HTTP config 端点与 CLI `plugin-settings` 共用）。
// 按 R03-002 从 index 出口导出，供 commands 层按模块入口引用。
export {
  buildPluginConfigView,
  extractPluginConfigSchema,
  validatePluginConfigPatch,
} from '@openliri/plugins/utils/pluginConfigValues.js';
export type {
  PluginConfigItemView,
  PluginConfigPatchResult,
  PluginConfigView,
} from '@openliri/plugins/utils/pluginConfigValues.js';
export { PluginManager } from '@openliri/plugins/managers/PluginManager';
