/**
 * Task 13：会话读取切面（SessionObservation）。
 *
 * 将 stat 身份、投影摘要/消息面、事件计数与事件切面 revision 绑定为同一读取结果；
 * 仅消费已校验的事件投影/快照，不改变事实源。
 *
 * 注意：`eventRevision` 是事件日志切面身份（generation:lastSeq:eventCount），
 * 与消息历史分页的 `projectionRevision`（消息视图身份 maxSeq:messageCount）
 * 语义不同，故使用独立字段名，避免两个不兼容定义共享同一字段。
 */
import type { SessionSummaryProjection } from './SessionQueryProjection';
import type { SessionSurfaceProjection } from './SessionSurfaceProjection';

export interface SessionObservation {
  sessionId: string;
  generation: number;
  lastSeq: number;
  eventCount: number;
  eventRevision: string;
  summary: SessionSummaryProjection;
  surface: SessionSurfaceProjection;
}

/**
 * identity-only 读取切面（不含 summary/surface）。
 * stats / turn-outline / event-search 等只需 eventRevision/计数，避免加载整份 surface。
 */
export type SessionObservationMeta = Pick<
  SessionObservation,
  'sessionId' | 'generation' | 'lastSeq' | 'eventCount' | 'eventRevision'
>;

export function makeEventRevision(
  generation: number,
  lastSeq: number,
  eventCount: number
): string {
  return `${generation}:${lastSeq}:${eventCount}`;
}
