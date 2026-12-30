// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PluginHost 的**宿主端口**（app 侧注入）。
 *
 * 目的：`PluginHost` 承载插件宿主编排，但**不依赖 app 的第一方插件、技能回退与 Python 适配器**：
 *  - `bundled`：app 的 `bundled/` 第一方插件发现；
 *  - `skillsFallback`：ClawHub 已安装技能的注册表回退；
 *  - `python`：Python 插件适配器工厂（app 的 `PythonPluginAdapter` 结构实现 {@link PythonPluginHandle}）。
 */

import type { PluginRegistry } from '../core/PluginRegistry';
import type { PluginRegistration } from '../types/PluginTypes';

/** 第一方内置插件元信息（app `bundled/` 提供） */
export interface BundledPluginMeta {
  name: string;
  version: string;
  entryPoint: string;
  enabled: boolean;
}

export interface BundledPluginProvider {
  scan(): BundledPluginMeta[];
}

/** 注册表回退记录（复用 `PluginRegistry` 的注册项类型，避免第二套模型） */
export type PluginFallbackRecord = PluginRegistration;

export type PluginFallbackResolver = (
  pluginId: string
) => PluginFallbackRecord | undefined;

export interface SkillsPluginFallbackProvider {
  createFallbackLoader(): PluginFallbackResolver;
  /** 把插件注册表注入技能侧（ClawHub），使已安装技能可注册到插件系统 */
  attachPluginRegistry(registry: PluginRegistry): void;
}

/** Python 插件句柄（app `PythonPluginAdapter` 结构实现） */
export interface PythonPluginHandle {
  initialize(): Promise<void>;
  activate(): Promise<void>;
  /** #2358：停用并注销工具（保留进程） */
  deactivate?(): Promise<void>;
  destroy(): Promise<void>;
  getState(): string;
}

/** Python 插件配置（安装器与适配器共用的公共类型） */
import type { PythonPluginConfig } from '../types/PythonPluginConfig';
export type { PythonPluginConfig };

export interface PythonPluginRuntimePort {
  /** 创建适配器并完成 initialize/activate */
  create(config: PythonPluginConfig): Promise<PythonPluginHandle>;
  /** 解析插件目录的 Python 配置；非 Python 插件返回 null */
  resolveConfig(pluginDir: string): PythonPluginConfig | null;
}

export interface PluginHostPorts {
  bundled: BundledPluginProvider;
  skillsFallback: SkillsPluginFallbackProvider;
  python: PythonPluginRuntimePort;
}
