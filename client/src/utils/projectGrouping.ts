/**
 * 项目列表分组（置顶 / 今天 / 本周 / 更早 / 休眠 / 归档）。
 *
 * 纯函数：now、会话查询与时间解析由调用方注入，便于单测边界。
 */
import type { Workspace } from "@/stores/root-store/types";

interface SessionLike {
  updatedAt?: string;
}

export interface ProjectGroupOptions {
  /** 当前时间（毫秒），测试可固定 */
  now: number;
  sessionsOfProject: (projectId: string) => readonly SessionLike[];
  sessionTs: (session: SessionLike) => number;
}

export interface ProjectGroups {
  pinnedProjects: Workspace[];
  todayProjects: Workspace[];
  weekProjects: Workspace[];
  earlierProjects: Workspace[];
  dormantProjects: Workspace[];
  archivedProjects: Workspace[];
}

const PROJECT_DAY_MS = 1000 * 60 * 60 * 24;

export function groupProjects(
  projects: readonly Workspace[],
  { now, sessionsOfProject, sessionTs }: ProjectGroupOptions,
): ProjectGroups {
  const pinned: Workspace[] = [];
  const today: Workspace[] = [];
  const week: Workspace[] = [];
  const earlier: Workspace[] = [];
  const dormant: Workspace[] = [];
  const archived: Workspace[] = [];

  for (const project of projects) {
    if (project.pinned) {
      pinned.push(project);
      continue;
    }
    const sessions = sessionsOfProject(project.id);
    // 无会话项目用创建时间归组，避免全部堆进「今天」
    const latest =
      sessions.length > 0
        ? Math.max(...sessions.map((session) => sessionTs(session)))
        : project.createdAt || 0;
    const days = (now - latest) / PROJECT_DAY_MS;

    // 完结项目豁免休眠：按活跃时间进入今天/本周/更早
    if (project.status === "completed" || sessions.length === 0) {
      if (days <= 1) today.push(project);
      else if (days <= 7) week.push(project);
      else earlier.push(project);
      continue;
    }
    if (days <= 1) today.push(project);
    else if (days <= 7) week.push(project);
    else if (days <= 30) dormant.push(project);
    else archived.push(project);
  }

  return {
    pinnedProjects: pinned,
    todayProjects: today,
    weekProjects: week,
    earlierProjects: earlier,
    dormantProjects: dormant,
    archivedProjects: archived,
  };
}
