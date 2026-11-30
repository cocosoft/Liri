/**
 * 前端事件广播（infra 层端口 + 进程内单一状态），2026-12-01（packages 独立化 P2）
 *
 * 背景：`broadcastEvent` 原先由 app 的 `infrastructure/http/handlers/handler-utils` 持有，
 * service（Inbox / Notification / 会话标题 / 崩溃恢复）与 channels（Mobile 出站）都静态或
 * 动态 import 它 ⇒ 包反向依赖 app，无法独立编译。
 *
 * 为什么落在 infra：它是 service 与 channels 的**共同下界**（两者都在 infra 之上），
 * 落任一侧都会让另一侧上跳或形成包间环。
 *
 * 设计（与 app 侧原实现同构，不新增能力）：
 * - 广播通道（WebSocket / SSE）属装配职责，由 app 在启动期调用 {@link setBroadcastHandler} 注入；
 * - 本模块只保留**注入的引用**这一份状态；
 * - 未注入时为 no-op（与原实现 `() => {}` 默认值一致，行为不变）。
 */

export type BroadcastEventFn = (
  event: string,
  data?: Record<string, unknown>
) => void;

let broadcastEventFn: BroadcastEventFn = () => {};

/** 注册广播实现（由 app 的 LocalHTTPService 在装配期调用） */
export function setBroadcastHandler(fn: BroadcastEventFn): void {
  broadcastEventFn = fn;
}

/** 广播事件（委托给已注册实现；未注册时为 no-op） */
export function broadcastEvent(
  event: string,
  data?: Record<string, unknown>
): void {
  broadcastEventFn(event, data);
}
