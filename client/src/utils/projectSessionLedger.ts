/**
 * 项目工作区会话账本的前端读路径（对标 DSH Workspace.sessionIds）。
 *
 * 后端 `GET /v1/projects` 返回的 `sessionIds` 是项目会话归属的有序账本；
 * 前端优先按账本顺序展示会话/统计数量，同时补入账本刷新前刚创建的同项目会话，
 * 避免新建会话在 SSE `project:changed` 到达前短暂消失。
 */
import type { ProjectListItem } from "@/services/projectService";
import { sessionBelongsToProject } from "@/stores/selectors";

export type ProjectSessionLedger = Record<string, string[]>;

interface LedgerSessionLike {
  id: string;
  projectId?: string | null;
  workspaceId?: string | null;
}

export function buildProjectSessionLedger(
  projects: readonly Pick<ProjectListItem, "id" | "sessionIds">[],
): ProjectSessionLedger {
  const ledger: ProjectSessionLedger = {};
  for (const project of projects) {
    ledger[project.id] = Array.isArray(project.sessionIds)
      ? [...project.sessionIds]
      : [];
  }
  return ledger;
}

/**
 * 按项目账本取会话：
 * - 账本存在：先按 `sessionIds` 顺序映射当前会话列表，再补入归属该项目但
 *   尚未进账本的会话（新建/刷新窗口）；
 * - 账本缺失（后端未提供/旧数据）：回退到既有 metadata 归属判定。
 */
export function selectProjectSessionsByLedger<T extends LedgerSessionLike>(
  projectId: string,
  ledger: ProjectSessionLedger | undefined,
  sessions: readonly T[],
): T[] {
  if (!ledger || !(projectId in ledger)) {
    return sessions.filter((s) => sessionBelongsToProject(s, projectId));
  }
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of ledger[projectId] ?? []) {
    const session = byId.get(id);
    if (!session || seen.has(id)) continue;
    ordered.push(session);
    seen.add(id);
  }
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    if (!sessionBelongsToProject(session, projectId)) continue;
    ordered.push(session);
    seen.add(session.id);
  }
  return ordered;
}
