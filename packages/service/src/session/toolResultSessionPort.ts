/**
 * 会话级工具结果缓存清理 —— **推送注入端口**（issue #290）。
 *
 * `packages/service` 的 `SessionPruner` 在剪枝会话后需要清理 `ToolResultRegistry`
 * 中该会话的结果与轮次计数，但 service 层不得反向依赖 app/tool 层（R8）。
 * 仿照 `toolScopePort.ts`：由 entry 层在启动期推送注入真实实现，未注册时跳过清理。
 */

/** 只需要"清理某会话工具结果"这一面（`ToolResultRegistry` 可结构赋值） */
export interface ToolResultSessionDisposerPort {
  clearSession(sessionId: string): void;
}

let disposer: ToolResultSessionDisposerPort | undefined;

/** 组合根注册（app 启动期一次性调用；传 `undefined` 可清除，供测试） */
export function registerToolResultSessionDisposer(
  next: ToolResultSessionDisposerPort | undefined
): void {
  disposer = next;
}

/** 取端口；未注册 ⇒ `undefined`（调用方跳过清理） */
export function getToolResultSessionDisposer():
  | ToolResultSessionDisposerPort
  | undefined {
  return disposer;
}
