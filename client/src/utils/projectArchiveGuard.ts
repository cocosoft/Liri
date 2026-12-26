/**
 * Phase 4.2：归档前活跃工作检测。
 * 从 chat 流控制器/挂起流中筛出属于目标项目、仍活跃的会话。
 */
import { sessionBelongsToProject } from "@/stores/selectors";

export function findActiveSessionIdsForProject(
  projectId: string,
  sessions: Array<{
    id: string;
    projectId?: string | null;
    workspaceId?: string | null;
  }>,
  streamingSessionIds: string[],
  pausedSessionIds: string[],
): string[] {
  const active = new Set([...streamingSessionIds, ...pausedSessionIds]);
  return sessions
    .filter(
      (session) =>
        active.has(session.id) &&
        sessionBelongsToProject(session as never, projectId),
    )
    .map((session) => session.id);
}
