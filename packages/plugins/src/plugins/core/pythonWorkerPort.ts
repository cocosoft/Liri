// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Python 插件 worker 看护端口（由 app 注入真实 WorkerGuard/JsonRpcBridge）。
 *
 * 迁包背景（2026-12-08）：`PythonPluginAdapter` 下沉 `packages/plugins` 后不能 import app 的
 * `@modules/ai`；本端口把「进程看护 + 桥接」收窄为结构接口，app 侧用既有实现注入。
 */

/** 看护器构造参数（与 WorkerGuard + JsonRpcBridge 的拼装参数对齐） */
export interface PythonWorkerGuardOptions {
  pythonPath: string;
  workerScript: string;
  startupTimeoutMs: number;
  env: NodeJS.ProcessEnv;
  /** 子进程 → 主进程请求（服务注入 / config 读写等） */
  onChildRequest: (
    method: string,
    params: Record<string, unknown>
  ) => Promise<unknown>;
  /** 子进程 → 主进程通知帧 */
  onNotify: (frame: Record<string, unknown>) => void;
  /** 熔断文案 */
  circuitMessage: string;
  /** 崩溃自动恢复成功回调（重新做协议协商） */
  onRecovered: () => void | Promise<void>;
}

/** 桥接的最小面（仅 adapter 实际用到的两项） */
export interface PythonWorkerBridgePort {
  getProcess(): import('node:child_process').ChildProcess | null;
  sendNotify(frame: Record<string, unknown>): void;
}

/** 看护器最小面（仅 adapter 实际用到的五项） */
export interface PythonWorkerGuardPort {
  start(): Promise<void>;
  requestResult<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  destroy(): void;
  isReady(): boolean;
  getBridge(): PythonWorkerBridgePort;
}

export type PythonWorkerGuardFactory = (
  options: PythonWorkerGuardOptions
) => PythonWorkerGuardPort;
