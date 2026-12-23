/**
 * 阶段 P2（2026-12-22）：从事件重建的列表摘要与消息搜索投影（纯逻辑，可丢弃可重建）。
 *
 * 与既有存储层 metadata 派生计数同口径（`computeConversationCounts`），
 * 标题/工作目录来自对应 log-only 事件，状态来自不变量回放结果。
 */
import { computeConversationCounts } from "@openliri/infra/utils/sessionCounts";
import type { LiriEvent } from "../types/events";
import { replaySessionEvents } from "../state/sessionInvariant";
import { deriveSessionSurface } from "./SessionSurfaceProjection";
import type { SessionProjectionOverlay } from "./SessionMessageProjectionOverlay";

export interface SessionSummaryProjection {
  sessionId: string;
  lastSeq: number;
  lastActivityAt: number;
  messageCount: number;
  roundCount: number;
  title?: string;
  workspacePath?: string | null;
  openTurnId: number | null;
  suspendedTurnId: number | null;
  sessionStatus: string;
}

export interface ProjectedMessageMatch {
  id: string;
  role: string;
  content: string;
  timestamp: number;
  firstEventSeq?: number;
  lastEventSeq?: number;
}

export function projectSessionSummary(
  events: readonly LiriEvent[],
  overlay?: SessionProjectionOverlay | null,
): SessionSummaryProjection {
  const surface = deriveSessionSurface(events, overlay);
  const counts = computeConversationCounts(
    surface.messages as Array<{ role?: string }>,
  );
  const replay = replaySessionEvents(events);
  let lastSeq = 0;
  let lastActivityAt = 0;
  let title: string | undefined;
  let workspacePath: string | null | undefined;
  for (const event of events) {
    if (event.seq > lastSeq) lastSeq = event.seq;
    if (event.time > lastActivityAt) lastActivityAt = event.time;
    if (event.type === "session/title") {
      const data = event.data as { title?: unknown };
      if (typeof data.title === "string" && data.title.length > 0) {
        title = data.title;
      }
    } else if (event.type === "session/workspace_changed") {
      const data = event.data as { workspacePath?: unknown };
      if (data.workspacePath === null) workspacePath = null;
      else if (typeof data.workspacePath === "string") {
        workspacePath = data.workspacePath;
      }
    }
  }
  return {
    sessionId: events[0]?.sessionId ?? replay.state.sessionId,
    lastSeq,
    lastActivityAt,
    messageCount: counts.messageCount,
    roundCount: counts.roundCount,
    ...(title !== undefined ? { title } : {}),
    ...(workspacePath !== undefined ? { workspacePath } : {}),
    openTurnId: replay.state.openTurnId,
    suspendedTurnId: replay.state.suspendedTurnId,
    sessionStatus: replay.state.sessionStatus,
  };
}

export interface SearchProjectedOptions {
  limit?: number;
}

export function searchProjectedMessages(
  events: readonly LiriEvent[],
  query: string,
  options: SearchProjectedOptions = {},
): ProjectedMessageMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const projection = deriveSessionSurface(events);
  const matches: ProjectedMessageMatch[] = [];
  for (const message of projection.messages) {
    if (!message.content || !message.content.toLowerCase().includes(q)) {
      continue;
    }
    matches.push({
      id: message.id,
      role: message.role,
      content: message.content,
      timestamp: message.timestamp,
      ...(message.firstEventSeq !== undefined
        ? { firstEventSeq: message.firstEventSeq }
        : {}),
      ...(message.lastEventSeq !== undefined
        ? { lastEventSeq: message.lastEventSeq }
        : {}),
    });
    if (options.limit && matches.length >= options.limit) break;
  }
  return matches;
}
