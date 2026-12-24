/**
 * Task 13：会话读取切面（SessionObservation）。
 *
 * 将 stat 身份、投影摘要/消息面、事件计数与 revision 绑定为同一读取结果；
 * 仅消费已校验的事件投影/快照，不改变事实源。
 */
import type { SessionSummaryProjection } from "./SessionQueryProjection";
import type { SessionSurfaceProjection } from "./SessionSurfaceProjection";

export interface SessionObservation {
  sessionId: string;
  generation: number;
  lastSeq: number;
  eventCount: number;
  projectionRevision: string;
  summary: SessionSummaryProjection;
  surface: SessionSurfaceProjection;
}

export function makeProjectionRevision(
  generation: number,
  lastSeq: number,
  eventCount: number,
): string {
  return `${generation}:${lastSeq}:${eventCount}`;
}
