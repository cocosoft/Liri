/**
 * Task 21：会话事件 SSE 广播（Follow 传输层服务端出口）。
 *
 * 只广播已成功落盘的事件；未注入广播实现时 eventBroadcast no-op，不影响写入主路径。
 */
import { broadcastEvent } from "@openliri/infra/utils/eventBroadcast";
import type { LiriEvent } from "../types/events";

export const SESSION_EVENT_SSE_NAME = "session:event";

export function broadcastSessionEvent(event: LiriEvent): void {
  broadcastEvent(SESSION_EVENT_SSE_NAME, {
    sessionId: event.sessionId,
    event,
  });
}
