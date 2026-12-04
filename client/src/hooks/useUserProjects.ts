/**
 * useUserProjects — 用户项目的**共享数据源**（项目页与侧栏浮层共用）。
 *
 * 收敛两处历史差异：
 * - `ProjectsPage` 会额外拉 `GET /v1/projects` 并补齐 `worktrees`；
 * - 侧栏「项目」浮层此前只读本地 `worktrees` ⇒ 冷启动可能少列后端项目。
 *
 * 本 hook 统一做「拉取 → 补缺失 id → 按最近会话排序」，并返回后端原始列表
 * （自主执行开关 / sandboxPath 等字段只在后端列表里有）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRootStore } from "@/stores/root-store";
import { sessionBelongsToProject } from "@/stores/selectors";
import { listProjects, type ProjectListItem } from "@/services/projectService";
import type { Workspace } from "@/stores/root-store/types";
import { createLogger } from "@/utils/logger";

const logger = createLogger("hooks:useUserProjects");

/** 并发去重：Sidebar 与 ProjectsPage 同时挂载时只发一次请求 */
let inFlight: Promise<ProjectListItem[]> | null = null;

function loadProjectsOnce(): Promise<ProjectListItem[]> {
  if (!inFlight) {
    inFlight = listProjects().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

function sessionTs(session: { updatedAt?: string }): number {
  return session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0;
}

/** 按最近会话时间排序；同分用 id 兜底，保证刷新前后顺序稳定 */
function sortByRecentSession(
  projects: Workspace[],
  sessions: ReadonlyArray<{
    projectId?: string | null;
    workspaceId?: string | null;
    updatedAt?: string;
  }>,
): Workspace[] {
  const latestOf = (projectId: string): number => {
    let latest = 0;
    for (const session of sessions) {
      if (!sessionBelongsToProject(session, projectId)) continue;
      latest = Math.max(latest, sessionTs(session));
    }
    return latest;
  };
  return [...projects].sort(
    (a, b) => latestOf(b.id) - latestOf(a.id) || a.id.localeCompare(b.id),
  );
}

export interface UserProjectsCatalog {
  /** 仅用户创建的项目（已按最近活跃排序） */
  projects: Workspace[];
  /** 后端项目列表（含 autonomyEnabled / sandboxPath 等本地 worktree 没有的字段） */
  backendProjects: ProjectListItem[];
  /** 重新拉取后端项目（重新定位 / 自主执行开关变更后调用） */
  refresh: () => Promise<void>;
}

export function useUserProjects(): UserProjectsCatalog {
  const worktrees = useRootStore((s) => s.worktrees);
  const chatSessions = useRootStore((s) => s.chatSessions);
  const createWorkspace = useRootStore((s) => s.createWorkspace);
  const [backendProjects, setBackendProjects] = useState<ProjectListItem[]>([]);

  const refresh = useCallback(async () => {
    try {
      setBackendProjects(await loadProjectsOnce());
    } catch (e) {
      logger.warn("加载后端项目列表失败", { error: String(e) });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 只补缺失 id；不覆盖本地已有项（分桶/置顶/布局等字段只在本地）
  useEffect(() => {
    if (backendProjects.length === 0) return;
    const ids = new Set(Object.keys(worktrees));
    for (const project of backendProjects) {
      if (ids.has(project.id)) continue;
      createWorkspace({
        id: project.id,
        name: project.name,
        description: project.description,
        path: project.sandboxPath ?? "",
        workspaceSource: "user",
        workspaceType: "project",
      });
    }
  }, [backendProjects, worktrees, createWorkspace]);

  const projects = useMemo(() => {
    const list = Object.values(worktrees).filter(
      (w) => w.workspaceSource === "user",
    );
    return sortByRecentSession(list, chatSessions);
  }, [worktrees, chatSessions]);

  return { projects, backendProjects, refresh };
}
