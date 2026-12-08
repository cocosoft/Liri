// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Python 插件运行时配置（PythonPluginAdapter 构造入参）。
 *
 * 2026-12-08：类型下沉到 `@openliri/plugins`（安装器与适配器共用）；
 * 适配器实现仍留 app（依赖 app 的 AI 桥接类）。
 */
export interface PythonPluginConfig {
  pluginId: string;
  pluginName: string;
  version: string;
  /** venv 内解释器路径（spawn 必传，杜绝 PATH 误用） */
  pythonPath: string;
  /** 插件入口脚本（main.py） */
  workerScript: string;
  /** 启动超时（默认 15s，大依赖场景） */
  startupTimeoutMs?: number;
  /** 受限 env（buildSafeEnv 基线 + PYTHONPATH 注入 vendored SDK） */
  env?: NodeJS.ProcessEnv;
  /** 注入白名单（manifest inject） */
  inject?: string[];
  /** 注入白名单（manifest injectOptional） */
  injectOptional?: string[];
}
