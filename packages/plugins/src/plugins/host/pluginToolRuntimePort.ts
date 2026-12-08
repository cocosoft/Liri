// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 插件运行时的**工具侧端口**（宿主注入，包内不 import app/src）。
 *
 * 三类能力在 app 侧由既有单例实现：
 * - `getToolRegistry()`（`app/src/tools/ToolRegistry`）
 * - `isKnownToolCategory()`（`app/src/tools/toolCategories`）
 * - `registerRuntimeToolMeta` / `unregisterRuntimeToolMeta`（`app/src/tools/runtimeToolMeta`）
 *
 * 注册与解析沿用 `pluginConfigPort` 的 DI 口径（避免包内反向 import app）。
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';

export type PluginToolRiskClassPort =
  | 'read'
  | 'write'
  | 'shell'
  | 'external'
  | 'discuss'
  | 'undeclared';

/** 运行期工具元数据的最小结构（与 app 的 `RuntimeToolMeta` 结构兼容） */
export interface RuntimeToolMetaPort {
  category: string;
  pack: string;
  riskClass?: PluginToolRiskClassPort;
  riskPerAction?: boolean;
  readOnly?: boolean;
}

/** 工具登记表端口（`ToolRegistry` 的窄面） */
export interface PluginToolRegistryPort {
  getTool(name: string): Tool | null | undefined;
  registerTool(
    tool: Tool,
    options?: { onConflict?: 'error' | 'overwrite' }
  ): void;
  unregisterTool(name: string): void;
}

/** 工具运行时能力提供者（由 app 启动装配注册） */
export interface PluginToolRuntimeProvider {
  getToolRegistry(): PluginToolRegistryPort;
  isKnownToolCategory(value: string): boolean;
  registerRuntimeToolMeta(
    toolName: string,
    meta: RuntimeToolMetaPort
  ): () => void;
  unregisterRuntimeToolMeta(toolName: string): boolean;
}

let provider: PluginToolRuntimeProvider | null = null;

/** 注册提供者（app 启动装配；重复注册以最后一次为准） */
export function registerPluginToolRuntimeProvider(
  next: PluginToolRuntimeProvider
): void {
  provider = next;
}

/** 解析提供者（未注册 ⇒ fail-closed，避免静默"注册了但模型看不见"） */
export function resolvePluginToolRuntimeProvider(): PluginToolRuntimeProvider {
  if (!provider) {
    throw new Error(
      '插件工具运行时端口未注册：请在 app 启动装配中调用 registerPluginToolRuntimeProvider()'
    );
  }
  return provider;
}
