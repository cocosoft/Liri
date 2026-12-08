// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Python 插件 worker 看护工厂（app 侧实现，注入 `@openliri/plugins` 的适配器）。
 *
 * 2026-12-08：`PythonPluginAdapter` 下沉后，包内只依赖结构端口 `PythonWorkerGuardFactory`；
 * 真实实现仍是 app 的既有 `WorkerGuard` + `JsonRpcBridge`（视觉链路同源）。
 */

import { JsonRpcBridge, WorkerGuard } from '@modules/ai';
import type { PythonWorkerGuardFactory } from '@openliri/plugins/core/pythonWorkerPort';

export const createPythonWorkerGuard: PythonWorkerGuardFactory = (opts) =>
  new WorkerGuard({
    circuitMessage: opts.circuitMessage,
    onRecovered: opts.onRecovered,
    createBridge: () =>
      new JsonRpcBridge({
        pythonPath: opts.pythonPath,
        workerScript: opts.workerScript,
        startupTimeoutMs: opts.startupTimeoutMs,
        env: opts.env,
        onChildRequest: opts.onChildRequest,
        onNotify: opts.onNotify,
      }),
  });
