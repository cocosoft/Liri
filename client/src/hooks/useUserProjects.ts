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
import { listProjects, type ProjectListItem } from "@/services/projectService";
import type { Workspace } from "@/stores/root-store/types";
import { createLogger } from "@/utils/logger";
import {
  selectMissingProjects,
  selectProjectStatusUpdates,
  sortProjectsByRecentSession,
  toWorkspaceCreateInput,
} from "@/utils/projectMerge";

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
  const updateWorkspace = useRootStore((s) => s.updateWorkspace);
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
    const missing = selectMissingProjects(
      backendProjects,
      new Set(Object.keys(worktrees)),
    );
    for (const project of missing) {
      createWorkspace(toWorkspaceCreateInput(project));
    }
  }, [backendProjects, worktrees, createWorkspace]);

  // P2-5 前置：后端完成状态回写到本地（仅 backendProjects 变化时执行，
  // 避免本地乐观更新触发本 effect 又把自己覆盖回去）。
  useEffect(() => {
    if (backendProjects.length === 0) return;
    const updates = selectProjectStatusUpdates(
      backendProjects,
      useRootStore.getState().worktrees,
    );
    for (const update of updates) {
      updateWorkspace(update.id, { status: update.status });
    }
  }, [backendProjects, updateWorkspace]);

  const projects = useMemo(() => {
    const list = Object.values(worktrees).filter(
      (w) => w.workspaceSource === "user",
    );
    return sortProjectsByRecentSession(list, chatSessions);
  }, [worktrees, chatSessions]);

  return { projects, backendProjects, refresh };
}
