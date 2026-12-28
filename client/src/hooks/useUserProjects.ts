/**
 * useUserProjects — 用户项目的**共享数据源**（项目首页与项目详情共用）。
 *
 * 事实源：`GET /v1/projects`（后端 ProjectStore）。
 * - 目录 = 后端项目列表，本地同 id 项只用于覆盖展示字段（重命名/置顶/布局等）；
 * - 本地独有的残留项（如旧链路 `wt-*`）不进入目录 —— 修复首页项目数大于后端项目数的漂移；
 * - 后端不可用时退回本地列表（真降级：至少能打开已有项目，并记录 warn）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRootStore } from "@/stores/root-store";
import { listProjects, type ProjectListItem } from "@/services/projectService";
import { sseService } from "@/services/sseService";
import type { Workspace } from "@/stores/root-store/types";
import { createLogger } from "@/utils/logger";
import {
  reconcileProjectCatalog,
  selectMissingProjects,
  selectProjectStatusUpdates,
  sortProjectsByRecentSession,
  toWorkspaceCreateInput,
} from "@/utils/projectMerge";

const logger = createLogger("hooks:useUserProjects");

/** 并发去重：多个消费方同时挂载时只发一次请求 */
let inFlight: Promise<ProjectListItem[]> | null = null;

function loadProjectsOnce(): Promise<ProjectListItem[]> {
  if (!inFlight) {
    inFlight = listProjects().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/** 后端项目列表加载态（首次失败才进入 failed，由本地列表兜底） */
interface BackendLoadState {
  loaded: boolean;
  failed: boolean;
}

export interface UserProjectsCatalog {
  /** 项目目录（后端为事实源，已按最近活跃排序） */
  projects: Workspace[];
  /** 后端项目列表（含 autonomyEnabled / sandboxPath 等本地 worktree 没有的字段） */
  backendProjects: ProjectListItem[];
  /** 首次加载中（首页据此显示占位，避免先展示本地残留再跳变） */
  loading: boolean;
  /** 重新拉取后端项目（重新定位 / 自主执行开关变更后调用） */
  refresh: () => Promise<void>;
}

export function useUserProjects(): UserProjectsCatalog {
  const worktrees = useRootStore((s) => s.worktrees);
  const chatSessions = useRootStore((s) => s.chatSessions);
  const createWorkspace = useRootStore((s) => s.createWorkspace);
  const updateWorkspace = useRootStore((s) => s.updateWorkspace);
  const [backendProjects, setBackendProjects] = useState<ProjectListItem[]>([]);
  const [backendLoad, setBackendLoad] = useState<BackendLoadState>({
    loaded: false,
    failed: false,
  });

  const refreshSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const list = await loadProjectsOnce();
      if (seq !== refreshSeq.current) return;
      setBackendProjects(list);
      setBackendLoad({ loaded: true, failed: false });
    } catch (e) {
      if (seq !== refreshSeq.current) return;
      logger.warn("加载后端项目列表失败", { error: String(e) });
      // 已成功加载过则保留既有目录（不因一次刷新失败清空）；
      // 首次失败才标记 failed，由本地列表兜底。
      setBackendLoad((prev) =>
        prev.loaded ? prev : { loaded: false, failed: true },
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Phase 4.4：项目目录变更 SSE（create/update/delete/relocate/archive/pin）
  // 以及会话创建/删除（有序会话账本变化）触发共享目录刷新；
  // refreshSeq 丢弃过期响应，避免旧列表覆盖新状态。
  useEffect(() => {
    const onCatalogChanged = () => {
      void refresh();
    };
    sseService.on("project:changed", onCatalogChanged);
    sseService.on("session:created", onCatalogChanged);
    sseService.on("session:deleted", onCatalogChanged);
    return () => {
      sseService.off("project:changed", onCatalogChanged);
      sseService.off("session:created", onCatalogChanged);
      sseService.off("session:deleted", onCatalogChanged);
    };
  }, [refresh]);

  const localUserProjects = useMemo(
    () => Object.values(worktrees).filter((w) => w.workspaceSource === "user"),
    [worktrees],
  );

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

  const loading = !backendLoad.loaded && !backendLoad.failed;

  const projects = useMemo(() => {
    // 加载中不展示本地残留：否则首页会先显示 41/58 再跳回后端真实数量。
    if (!backendLoad.loaded && !backendLoad.failed) return [];
    if (backendLoad.failed) {
      return sortProjectsByRecentSession(localUserProjects, chatSessions);
    }
    return sortProjectsByRecentSession(
      reconcileProjectCatalog(backendProjects, localUserProjects),
      chatSessions,
    );
  }, [backendLoad, backendProjects, localUserProjects, chatSessions]);

  return {
    projects,
    backendProjects,
    loading,
    refresh,
  };
}
