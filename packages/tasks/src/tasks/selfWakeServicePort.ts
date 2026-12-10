/**
 * SelfWake 服务端口（packages/tasks，2026-12-10，S5 期 6）
 *
 * **为什么需要**：`goal/goalIdleContinuation` 与 `tool-task/SelfWakeTool` 都需要
 * "当前进程的 SelfWake 服务单例"，而该单例由 app 组合根（`tasks/Cg3Bootstrap`）装配。
 * 直接 import `@modules/tasks/Cg3Bootstrap` 会让包反向依赖 `app/src`。
 *
 * **语义**：未注册 / CG3 未启动 ⇒ 返回 `null`（调用方按"无空闲续接 / 服务未初始化"降级，
 * 与迁移前 `getCg3SelfWakeService()` 的既有语义一致）。
 */

import type { SelfWakeService } from './selfwake/SelfWakeService';

let provider: (() => SelfWakeService | null) | null = null;

/** 注册实现（app 组合根 / 测试 setup 调用） */
export function registerSelfWakeServiceProvider(
  next: () => SelfWakeService | null
): void {
  provider = next;
}

/** 取当前服务；未装配 ⇒ `null`（不是错误状态：CLI / 单测 / 未启用 CG3 均属此列） */
export function getSelfWakeService(): SelfWakeService | null {
  return provider ? provider() : null;
}
