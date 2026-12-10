/**
 * 2026-12-10（S5 期 4）—— 原址**转发**。实现已下沉 `@openliri/tool-runtime/python/WorkerGuard`。
 *
 * Python worker 桥簇（WorkerGuard / StdioBridge / JsonRpcBridge + `vision_worker.py`）由
 * 工具运行时包承载 ⇒ `packages/tool-media` 与媒体侧车子进程不再经 app 的 `@modules/ai` 取实现。
 */
export * from '@openliri/tool-runtime/python/WorkerGuard';
