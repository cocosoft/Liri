/**
 * 阶段 P2（2026-12-22）：L2 会话面投影（纯逻辑，无 I/O）。
 *
 * - `surfaceEvents`：按冻结分类表筛出的消息面事件；
 * - `messages`：复用既有 EventMessageDeriver 单一派生实现（禁止复制第二套派生逻辑）；
 * - `logOnlyCount`：仅审计/遥测等不投影为消息面的事件条数。
 */
import {
  EVENT_SURFACE_CLASS,
  SESSION_EVENT_SURFACE,
} from "../contracts/eventSurface";
import type { LiriEvent } from "../types/events";
import {
  deriveMessagesFromEvents,
  type DerivedMessage,
} from "../storage/EventMessageDeriver";
import {
  applySessionProjectionOverlay,
  extractSessionProjectionOverlayFromEvents,
  type SessionProjectionOverlay,
} from "./SessionMessageProjectionOverlay";

export interface SessionSurfaceProjection {
  surfaceEvents: LiriEvent[];
  logOnlyEvents: LiriEvent[];
  logOnlyCount: number;
  messages: DerivedMessage[];
}

export function filterSurfaceEvents(events: readonly LiriEvent[]): LiriEvent[] {
  return events.filter(
    (event) =>
      SESSION_EVENT_SURFACE[event.type] === EVENT_SURFACE_CLASS.surface,
  );
}

export function deriveSessionSurface(
  events: readonly LiriEvent[],
  overlay?: SessionProjectionOverlay | null,
): SessionSurfaceProjection {
  const surfaceEvents: LiriEvent[] = [];
  const logOnlyEvents: LiriEvent[] = [];
  for (const event of events) {
    if (SESSION_EVENT_SURFACE[event.type] === EVENT_SURFACE_CLASS.surface) {
      surfaceEvents.push(event);
    } else {
      logOnlyEvents.push(event);
    }
  }
  // 派生实现仍接收全量事件：log-only 控制事件（如挂起标记）可影响消息收尾元数据，
  // 但不进入 surfaceEvents 列表（严格区分“消息面事件”与“可影响派生的控制事件”）。
  const derived = deriveMessagesFromEvents([...events], []);
  // 事件日志内自包含的投影快照优先（事件化事实源）；外部 metadata 覆盖作为兼容桥补充。
  const eventOverlay = extractSessionProjectionOverlayFromEvents(events);
  let messages = derived;
  if (eventOverlay) {
    messages = applySessionProjectionOverlay(messages, eventOverlay);
  }
  if (overlay) {
    messages = applySessionProjectionOverlay(messages, overlay);
  }
  return {
    surfaceEvents,
    logOnlyEvents,
    logOnlyCount: logOnlyEvents.length,
    messages,
  };
}
