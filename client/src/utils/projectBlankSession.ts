/**
 * Phase 4.2：项目空白会话复用。
 *
 * 口径：项目内 `messageCount === 0` 的会话视为空白会话；
 * 新建会话入口优先复用当前空白会话，否则复用最近的一个空白会话，
 * 从而保留该会话未发送草稿（草稿按 sessionId 持久化）。
 */
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";

export function findReusableProjectBlankSession(
  projectId: string,
): { id: string } | null {
  const state = useRootStore.getState();
  const blankSessions = state.chatSessions.filter(
    (session) =>
      sessionBelongsToProject(session, projectId) &&
      (session.messageCount ?? 0) === 0,
  );
  if (blankSessions.length === 0) return null;
  const current = blankSessions.find((s) => s.id === state.currentSessionId);
  return current ?? blankSessions[0] ?? null;
}
