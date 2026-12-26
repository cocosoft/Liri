/**
 * Workspace Slice — 工作空间统一状态管理 + 旧 workspaceStore 状态
 *
 * 合并环境隔离 + 任务管理 + 会话历史 + UI 布局为一个 Workspace 模型。
 * workspaceStore.ts 作为薄镜像，通过 subscribe 自动同步。
 */

import type { StateCreator } from "zustand";
import type {
  Workspace,
  WorkspaceLayout,
  WorkspaceTransition,
  WorkItem as RootWorkItem,
} from "./types";
import {
  WORKSPACE_STATUS_ACTIVE,
  WORKSPACE_STATUS_ARCHIVED,
  createDefaultWorkspaceLayout,
} from "./types";
import type { RootState } from "./index";
import type { WorkspaceListItem } from "@/services/workspaceService";
import type {
  WorkItem as OldWorkItem,
  WorkItemStatus,
} from "@/stores/workStore";
import {
  createProjectWorkItem,
  deleteProjectWorkItem,
  listProjectWorkItems,
  renameProject,
  updateProjectPin,
  updateProjectSortOrder,
  updateProjectStatus,
  updateProjectWorkItem,
} from "@/services/projectService";
import { createLogger } from "@/utils/logger";

const logger = createLogger("root-store:workspaceSlice");

// ─── 系统工作空间（内置模块，不持久化） ─────────────────

function systemWorkspace(
  id: string,
  name: string,
  workspaceType: "chat" | "module",
): Workspace {
  return {
    id,
    name,
    path: "",
    workspaceSource: "system",
    workspaceType,
    modelConfig: { modelId: "", providerId: "" },
    agentId: "",
    knowledgeBaseIds: [],
    workItems: [],
    executionPhase: null,
    layout: createDefaultWorkspaceLayout(),
    createdAt: 0,
    updatedAt: 0,
  };
}

export const SYSTEM_WORKSPACES: Record<string, Workspace> = {
  chat: systemWorkspace("chat", "聊天", "chat"),
  media: systemWorkspace("media", "媒体", "module"),
  office: systemWorkspace("office", "办公", "module"),
  calendar: systemWorkspace("calendar", "日历", "module"),
  translation: systemWorkspace("translation", "翻译", "module"),
  knowledge: systemWorkspace("knowledge", "知识库", "module"),
};

// ─── Slice 接口 ────────────────────────────────────────

export interface WorkspaceSlice {
  // ── Workspace 字段 ──
  /** 当前工作空间 ID */
  currentWorkspaceId: string | null;

  /** 所有工作空间 */
  worktrees: Record<string, Workspace>;

  /** 最近使用的工作空间 ID */
  recentWorkspaceIds: string[];

  /** 当前 worktree 切换的状态 */
  transition: WorkspaceTransition | null;

  /** 加载/切换过程中的错误信息 */
  error: string | null;

  /** 是否正在加载 */
  isLoading: boolean;

  // ── 旧 workspaceStore 兼容字段 ──
  /** 工作空间列表（workspaceStore 镜像源） */
  workspaceList: WorkspaceListItem[];

  /** 后端 API 是否就绪 */
  backendReady: boolean;

  // ─── Workspace 动作 ───
  createWorkspace: (config: {
    name: string;
    path: string;
    description?: string;
    workspaceSource?: "system" | "user";
    workspaceType?: "module" | "project" | "chat";
    /** P0b: 使用后端返回的 projectId 作为 worktree ID，统一前后端 */
    id?: string;
    /** Phase 0.C：后端持久化的置顶状态 */
    pinned?: boolean;
    /** Phase 4.1：后端持久化的排序权重 */
    sortOrder?: number;
    /** Phase 0.5：后端 updatedAt 乐观并发基线 */
    remoteUpdatedAt?: string;
  }) => string;
  /** @deprecated 使用 enterModule() 替代模块级操作。此方法仅保留工作空间级联动（gitStore/knowledge）。 */
  switchWorkspace: (id: string) => Promise<void>;
  deleteWorkspace: (id: string) => Promise<void>;
  /** 更新工作空间名称或路径（status 供后端列表回写使用） */
  updateWorkspace: (
    id: string,
    updates: {
      name?: string;
      path?: string;
      description?: string;
      status?: Workspace["status"];
      sortOrder?: number;
    },
  ) => void;
  /** S7: 标记项目为已完成（前端乐观更新 + 后端持久化） */
  completeWorkspace: (id: string) => Promise<void>;
  /** 重命名项目（前端乐观更新 + 后端持久化，失败回滚；2026-12-16） */
  renameWorkspace: (id: string, name: string) => Promise<void>;
  /** S7: 取消项目完成标记（前端乐观更新 + 后端持久化） */
  uncompleteWorkspace: (id: string) => Promise<void>;
  /** Phase 4.1: 归档项目（前端乐观更新 + 后端持久化） */
  archiveWorkspace: (id: string) => Promise<void>;
  /** Phase 4.1: 取消归档（恢复为 active） */
  unarchiveWorkspace: (id: string) => Promise<void>;
  /** P2/S7: 置顶项目 */
  togglePinWorkspace: (id: string) => Promise<void>;
  /** Phase 4.1: 手动排序（按 orderedIds 写入 sortOrder 并持久化） */
  reorderWorkspaces: (orderedIds: string[]) => Promise<void>;
  updateWorkspaceLayout: (layout: Partial<WorkspaceLayout>) => void;
  bindGitRepo: (workspaceId: string, repoPath: string) => void;
  bindModel: (workspaceId: string, modelId: string, providerId: string) => void;
  bindAgent: (workspaceId: string, agentId: string) => void;
  addKnowledgeBase: (workspaceId: string, kbId: string) => void;
  removeKnowledgeBase: (workspaceId: string, kbId: string) => void;

  // ─── 旧 workspaceStore 兼容动作（异步，调用 workspaceService）───
  /** 获取工作空间列表 */
  listWorkspaces: () => Promise<void>;
  /** 打开工作空间：加载信息 + 工作项列表 */
  openWorkspace: (workspaceId: string) => Promise<void>;
  /** 创建工作项 */
  createWorkItem: (title: string) => Promise<void>;
  /** 更新工作项状态 */
  updateWorkItemStatus: (
    itemId: string,
    status: WorkItemStatus,
  ) => Promise<void>;
  /** 删除工作项（V-37） */
  deleteWorkItem: (itemId: string) => Promise<void>;
  /** 检查后端就绪 */
  checkBackendReady: () => Promise<void>;
  /** 重置状态 */
  resetWorkspace: () => void;
}

// ─── Slice 实现 ────────────────────────────────────────

export const createWorkspaceSlice: StateCreator<
  RootState,
  [],
  [],
  WorkspaceSlice
> = (set, get) => ({
  // ── 初始状态 ──
  currentWorkspaceId: "chat",
  worktrees: { ...SYSTEM_WORKSPACES },
  recentWorkspaceIds: [],
  transition: null,
  error: null,
  isLoading: false,
  workspaceList: [],
  backendReady: false,

  // ─── Workspace 动作 ──────────────────────────────────

  createWorkspace: (config) => {
    // P0b: 使用后端返回的 projectId，否则自动生成
    const id =
      config.id ?? `wt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();

    const worktree: Workspace = {
      id,
      name: config.name,
      path: config.path,
      description: config.description,
      workspaceSource: config.workspaceSource ?? "user",
      workspaceType: config.workspaceType ?? "project",
      ...(config.pinned !== undefined ? { pinned: config.pinned } : {}),
      ...(config.sortOrder !== undefined
        ? { sortOrder: config.sortOrder }
        : {}),
      ...(config.remoteUpdatedAt
        ? { remoteUpdatedAt: config.remoteUpdatedAt }
        : {}),
      modelConfig: { modelId: "", providerId: "" },
      agentId: "",
      knowledgeBaseIds: [],
      workItems: [],
      executionPhase: null,
      layout: createDefaultWorkspaceLayout(),
      createdAt: now,
      updatedAt: now,
    };

    set((state) => ({
      worktrees: { ...state.worktrees, [id]: worktree },
      recentWorkspaceIds: [id, ...state.recentWorkspaceIds].slice(0, 20),
    }));

    logger.info("工作空间创建", {
      workspaceId: id,
      name: config.name,
      path: config.path,
    });
    return id;
  },

  updateWorkspace: (id, updates) => {
    set((state) => {
      const wt = state.worktrees[id];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [id]: { ...wt, ...updates, updatedAt: Date.now() },
        },
      };
    });
    logger.info("工作空间更新", { workspaceId: id, ...updates });
  },

  renameWorkspace: async (id, name) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: { ...prev, name, updatedAt: Date.now() },
      },
    }));
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await renameProject(id, name, prev.remoteUpdatedAt)
        : await renameProject(id, name);
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
      logger.info("项目已重命名（已持久化）", { workspaceId: id, name });
    } catch (e) {
      logger.warn("项目重命名持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => ({
        worktrees: { ...state.worktrees, [id]: prev },
      }));
    }
  },

  completeWorkspace: async (id) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: { ...prev, status: "completed", updatedAt: Date.now() },
      },
    }));
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await updateProjectStatus(id, "completed", prev.remoteUpdatedAt)
        : await updateProjectStatus(id, "completed");
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
      logger.info("项目已标记完成（已持久化）", { workspaceId: id });
    } catch (e) {
      logger.warn("项目完成状态持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => ({
        worktrees: { ...state.worktrees, [id]: prev },
      }));
    }
  },

  uncompleteWorkspace: async (id) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: { ...prev, status: "active", updatedAt: Date.now() },
      },
    }));
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await updateProjectStatus(id, "active", prev.remoteUpdatedAt)
        : await updateProjectStatus(id, "active");
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
      logger.info("项目已取消完成（已持久化）", { workspaceId: id });
    } catch (e) {
      logger.warn("项目完成状态持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => ({
        worktrees: { ...state.worktrees, [id]: prev },
      }));
    }
  },

  archiveWorkspace: async (id) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: {
          ...prev,
          status: WORKSPACE_STATUS_ARCHIVED,
          updatedAt: Date.now(),
        },
      },
    }));
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await updateProjectStatus(
            id,
            WORKSPACE_STATUS_ARCHIVED,
            prev.remoteUpdatedAt,
          )
        : await updateProjectStatus(id, WORKSPACE_STATUS_ARCHIVED);
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
      logger.info("项目已归档（已持久化）", { workspaceId: id });
    } catch (e) {
      logger.warn("项目归档持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => ({
        worktrees: { ...state.worktrees, [id]: prev },
      }));
    }
  },

  unarchiveWorkspace: async (id) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: {
          ...prev,
          status: WORKSPACE_STATUS_ACTIVE,
          updatedAt: Date.now(),
        },
      },
    }));
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await updateProjectStatus(
            id,
            WORKSPACE_STATUS_ACTIVE,
            prev.remoteUpdatedAt,
          )
        : await updateProjectStatus(id, WORKSPACE_STATUS_ACTIVE);
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
      logger.info("项目已恢复（已持久化）", { workspaceId: id });
    } catch (e) {
      logger.warn("项目恢复持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => ({
        worktrees: { ...state.worktrees, [id]: prev },
      }));
    }
  },

  reorderWorkspaces: async (orderedIds) => {
    if (orderedIds.length === 0) return;
    const prev = new Map<string, number | undefined>();
    const remotePrev = new Map<string, string | undefined>();
    set((state) => {
      const next = { ...state.worktrees };
      orderedIds.forEach((id, index) => {
        const wt = next[id];
        if (!wt) return;
        prev.set(id, wt.sortOrder);
        remotePrev.set(id, wt.remoteUpdatedAt);
        next[id] = { ...wt, sortOrder: index };
      });
      return { worktrees: next };
    });
    try {
      const results = await Promise.all(
        orderedIds.map(async (id, index) => {
          if (!prev.has(id)) return { id, updatedAt: undefined };
          const expected = remotePrev.get(id);
          const updatedAt = expected
            ? await updateProjectSortOrder(id, index, expected)
            : await updateProjectSortOrder(id, index);
          return { id, updatedAt };
        }),
      );
      const nextRemote = new Map(
        results
          .filter(
            (r): r is { id: string; updatedAt: string } =>
              typeof r.updatedAt === "string" && r.updatedAt.length > 0,
          )
          .map((r) => [r.id, r.updatedAt]),
      );
      if (nextRemote.size > 0) {
        set((state) => {
          const next = { ...state.worktrees };
          for (const [id, remoteUpdatedAt] of nextRemote) {
            const wt = next[id];
            if (wt) next[id] = { ...wt, remoteUpdatedAt };
          }
          return { worktrees: next };
        });
      }
    } catch (e) {
      logger.warn("项目手动排序持久化失败，已回滚", { error: String(e) });
      set((state) => {
        const next = { ...state.worktrees };
        for (const [id, sortOrder] of prev) {
          const wt = next[id];
          if (!wt) continue;
          const restored = { ...wt };
          if (sortOrder === undefined) delete restored.sortOrder;
          else restored.sortOrder = sortOrder;
          next[id] = restored;
        }
        return { worktrees: next };
      });
    }
  },

  togglePinWorkspace: async (id) => {
    const prev = get().worktrees[id];
    if (!prev) return;
    const nextPinned = !prev.pinned;
    // Phase 0.C：乐观更新 + 后端 PATCH 持久化，失败回滚。
    set((state) => ({
      worktrees: {
        ...state.worktrees,
        [id]: { ...prev, pinned: nextPinned, updatedAt: Date.now() },
      },
    }));
    logger.info(nextPinned ? "项目已置顶" : "取消置顶", {
      workspaceId: id,
      name: prev.name,
    });
    try {
      const updatedAt = prev.remoteUpdatedAt
        ? await updateProjectPin(id, nextPinned, prev.remoteUpdatedAt)
        : await updateProjectPin(id, nextPinned);
      if (updatedAt) {
        set((state) => {
          const wt = state.worktrees[id];
          return wt
            ? {
                worktrees: {
                  ...state.worktrees,
                  [id]: { ...wt, remoteUpdatedAt: updatedAt },
                },
              }
            : state;
        });
      }
    } catch (e) {
      logger.warn("项目置顶持久化失败，已回滚", {
        workspaceId: id,
        error: String(e),
      });
      set((state) => {
        const current = state.worktrees[id];
        if (!current) return state;
        return {
          worktrees: {
            ...state.worktrees,
            [id]: { ...current, pinned: prev.pinned },
          },
        };
      });
    }
  },

  /** @deprecated 使用 enterModule() 替代模块级操作。此方法仅保留工作空间级联动（gitStore/knowledge）。 */
  switchWorkspace: async (id) => {
    if (import.meta.env.DEV) {
      logger.warn(
        "[Deprecated] switchWorkspace() 已标记废弃，模块级操作请用 enterModule()。workspace 级切换仍可用。",
      );
    }
    if (!get().worktrees[id]) {
      set({ error: `工作空间 ${id} 不存在` });
      return;
    }

    set({
      transition: { targetId: id, status: "pending", errors: [] },
      isLoading: true,
      error: null,
    });

    const loadTasks: Promise<{
      source: string;
      ok: boolean;
      error?: string;
    }>[] = [];

    loadTasks.push(
      (async () => {
        try {
          return { source: "session", ok: true };
        } catch (e) {
          return { source: "session", ok: false, error: String(e) };
        }
      })(),
    );

    loadTasks.push(
      (async () => {
        try {
          const wt = get().worktrees[id];
          if (wt?.gitRepo?.path) {
            // gitStore 预留
          }
          return { source: "git", ok: true };
        } catch (e) {
          return { source: "git", ok: false, error: String(e) };
        }
      })(),
    );

    loadTasks.push(
      (async () => {
        try {
          return { source: "knowledge", ok: true };
        } catch (e) {
          return { source: "knowledge", ok: false, error: String(e) };
        }
      })(),
    );

    const results = await Promise.all(loadTasks);
    const errors = results
      .filter((r) => !r.ok)
      .map((r) => ({ source: r.source, error: r.error! }));

    const transitionStatus = errors.length === 0 ? "completed" : "partial";

    set({
      currentWorkspaceId: id,
      recentWorkspaceIds: [
        id,
        ...get().recentWorkspaceIds.filter((rid) => rid !== id),
      ].slice(0, 20),
      transition: {
        targetId: id,
        status: transitionStatus,
        errors,
      },
      isLoading: false,
      error:
        errors.length > 0
          ? `部分资源加载失败: ${errors.map((e) => e.source).join(", ")}`
          : null,
    });

    logger.info("工作空间切换", {
      workspaceId: id,
      status: transitionStatus,
      errors: errors.length,
    });
  },

  deleteWorkspace: async (id) => {
    const wt = get().worktrees[id];
    if (wt?.workspaceSource === "system") {
      logger.warn("禁止删除系统工作空间", { workspaceId: id });
      return;
    }

    // Phase 0.B：只清理本地投影。后端移除工作区注册由调用方显式走
    // `deleteProject`，不再调用旧 `/v1/workspaces/:id`（会按路径物理删除目录）。
    const { [id]: _removed, ...rest } = get().worktrees;

    set((state) => ({
      worktrees: rest,
      recentWorkspaceIds: state.recentWorkspaceIds.filter((rid) => rid !== id),
      currentWorkspaceId:
        state.currentWorkspaceId === id ? "chat" : state.currentWorkspaceId,
    }));

    logger.info("工作空间删除", { workspaceId: id });
  },

  updateWorkspaceLayout: (layout) => {
    const id = get().currentWorkspaceId;
    if (!id) return;

    set((state) => {
      const wt = state.worktrees[id];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [id]: {
            ...wt,
            layout: { ...wt.layout, ...layout },
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  bindGitRepo: (workspaceId, repoPath) => {
    set((state) => {
      const wt = state.worktrees[workspaceId];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [workspaceId]: {
            ...wt,
            gitRepo: { path: repoPath, currentBranch: "" },
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  bindModel: (workspaceId, modelId, providerId) => {
    set((state) => {
      const wt = state.worktrees[workspaceId];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [workspaceId]: {
            ...wt,
            modelConfig: { modelId, providerId },
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  bindAgent: (workspaceId, agentId) => {
    set((state) => {
      const wt = state.worktrees[workspaceId];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [workspaceId]: { ...wt, agentId, updatedAt: Date.now() },
        },
      };
    });
  },

  addKnowledgeBase: (workspaceId, kbId) => {
    set((state) => {
      const wt = state.worktrees[workspaceId];
      if (!wt) return state;
      if (wt.knowledgeBaseIds.includes(kbId)) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [workspaceId]: {
            ...wt,
            knowledgeBaseIds: [...wt.knowledgeBaseIds, kbId],
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  removeKnowledgeBase: (workspaceId, kbId) => {
    set((state) => {
      const wt = state.worktrees[workspaceId];
      if (!wt) return state;
      return {
        worktrees: {
          ...state.worktrees,
          [workspaceId]: {
            ...wt,
            knowledgeBaseIds: wt.knowledgeBaseIds.filter((id) => id !== kbId),
            updatedAt: Date.now(),
          },
        },
      };
    });
  },

  // ─── 旧 workspaceStore 兼容动作（异步）───────────────

  listWorkspaces: async () => {
    try {
      const { workspaceService } = await import("@/services/workspaceService");
      const list = await workspaceService.listWorkspaces();
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      set({ workspaceList: list });
    } catch (err) {
      logger.warn("获取工作空间列表失败", err);
      set({ workspaceList: [] });
    }
  },

  openWorkspace: async (workspaceId: string) => {
    set({ isLoading: true, error: null });
    try {
      const wtId = workspaceId;
      const existing = get().worktrees[wtId];
      let items: OldWorkItem[];
      if (existing?.workspaceSource === "user") {
        // Phase 0.6：项目工作项走 /v1/projects/:id/items
        const records = await listProjectWorkItems(wtId);
        items = records.map((record) => ({
          id: record.id,
          title: record.title,
          description: record.description ?? "",
          status: record.status,
          workspaceId: record.workspaceId ?? wtId,
          createdAt: Date.parse(record.createdAt) || Date.now(),
          ...(record.updatedAt
            ? { updatedAt: Date.parse(record.updatedAt) || Date.now() }
            : {}),
        }));
      } else {
        const { workspaceService } = await import("@/services/workspaceService");
        const ws = await workspaceService.getWorkspace(workspaceId);
        items = await workspaceService.getWorkItems(workspaceId);

        // 确保 worktree 存在
        if (!get().worktrees[wtId]) {
          get().createWorkspace({
            name: ws?.path ?? "工作空间",
            path: ws?.path ?? workspaceId,
          });
        }
      }

      // 映射 workItems 到 RootWorkItem
      const mappedItems: RootWorkItem[] = items.map((item) => ({
        id: item.id,
        title: item.title,
        description: item.description ?? "",
        status: item.status,
        workspaceId: wtId,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt ?? item.createdAt,
      }));

      // 使用 set 更新当前 worktree 的 workItems
      set((s) => {
        const wt = s.worktrees[wtId];
        if (!wt) return s;
        return {
          currentWorkspaceId: wtId,
          worktrees: {
            ...s.worktrees,
            [wtId]: { ...wt, workItems: mappedItems, updatedAt: Date.now() },
          },
          isLoading: false,
        } as Partial<RootState>;
      });
    } catch (err) {
      // F-17b（2026-10-28）：**不再**为"后端不存在的 workspace"补一个本地幽灵 worktree。
      // 原实现在失败时 `createWorkspace({ name: workspaceId, path: workspaceId })`，
      // 把 404/不存在的旧 id 变成 `wt-*` 幽灵项并永久留在侧栏（真机复现：5 条
      // name/path 均等于 id 的无主项，且后端与磁盘都没有对应实体）。
      logger.warn("打开工作空间失败（不创建本地幽灵项）", {
        workspaceId,
        error: String(err),
      });
      set({
        currentWorkspaceId: workspaceId,
        isLoading: false,
        error: String(err),
      });
    }
  },

  createWorkItem: async (title: string) => {
    const wtId = get().currentWorkspaceId;
    if (!wtId) return;

    set({ isLoading: true, error: null });

    let sessionId: string | undefined;
    try {
      sessionId = get().currentSessionId ?? undefined;
    } catch {
      /* ignore */
    }

    const isUserProject =
      get().worktrees[wtId]?.workspaceSource === "user";
    let item: OldWorkItem;
    if (isUserProject) {
      const record = await createProjectWorkItem(wtId, {
        title,
        sessionId,
      });
      item = {
        id: record.id,
        title: record.title,
        description: record.description ?? "",
        status: record.status,
        workspaceId: record.workspaceId ?? wtId,
        createdAt: Date.parse(record.createdAt) || Date.now(),
        ...(record.updatedAt
          ? { updatedAt: Date.parse(record.updatedAt) || Date.now() }
          : {}),
      };
    } else {
      const { workspaceService } = await import("@/services/workspaceService");
      item = await workspaceService.createWorkItem(wtId, {
        title,
        sessionId,
      });
    }

    set((s) => {
      const wt = s.worktrees[wtId];
      if (!wt) return s;
      const mappedItem: RootWorkItem = {
        id: item.id,
        title: item.title,
        description: item.description ?? "",
        status: item.status,
        workspaceId: wtId,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt ?? item.createdAt,
      };
      return {
        ...s,
        worktrees: {
          ...s.worktrees,
          [wtId]: {
            ...wt,
            workItems: [...wt.workItems, mappedItem],
            updatedAt: Date.now(),
          },
        },
        isLoading: false,
      };
    });
  },

  updateWorkItemStatus: async (itemId: string, status: WorkItemStatus) => {
    const wtId = get().currentWorkspaceId;
    if (!wtId) return;

    // 乐观更新本地
    set((s) => {
      const wt = s.worktrees[wtId];
      if (!wt) return s;
      const now = Date.now();
      return {
        ...s,
        worktrees: {
          ...s.worktrees,
          [wtId]: {
            ...wt,
            workItems: wt.workItems.map((item) =>
              item.id === itemId
                ? {
                    ...item,
                    status,
                    updatedAt: now,
                  }
                : item,
            ),
            updatedAt: now,
          },
        },
      };
    });

    if (get().worktrees[wtId]?.workspaceSource === "user") {
      await updateProjectWorkItem(wtId, itemId, { status });
    } else {
      const { workspaceService } = await import("@/services/workspaceService");
      await workspaceService.updateWorkItem(wtId, itemId, { status });
    }
  },

  deleteWorkItem: async (itemId: string) => {
    const wtId = get().currentWorkspaceId;
    if (!wtId) return;

    if (get().worktrees[wtId]?.workspaceSource === "user") {
      const deleted = await deleteProjectWorkItem(wtId, itemId);
      if (!deleted) {
        throw new Error(`删除工作项失败（projectId=${wtId}, itemId=${itemId}）`);
      }
    } else {
      const { workspaceService } = await import("@/services/workspaceService");
      const backendWsId =
        await workspaceService.resolveBackendWorkspaceId(wtId);
      if (!backendWsId) {
        throw new Error(
          `无法解析项目所属工作空间（projectId=${wtId}），工作项未删除`,
        );
      }

      // 删除不可回滚，故与状态更新的"乐观更新"不同：**先等后端确认删除成功再改本地**，
      // 避免出现"UI 里已消失、后端仍在"的假象（失败时本地不动，由调用方提示）
      await workspaceService.deleteWorkItem(backendWsId, itemId);
    }

    set((s) => {
      const wt = s.worktrees[wtId];
      if (!wt) return s;
      const now = Date.now();
      return {
        ...s,
        worktrees: {
          ...s.worktrees,
          [wtId]: {
            ...wt,
            workItems: wt.workItems.filter((item) => item.id !== itemId),
            updatedAt: now,
          },
        },
      };
    });
  },

  checkBackendReady: async () => {
    const { workspaceService } = await import("@/services/workspaceService");
    const ready = await workspaceService.isBackendReady();
    set({ backendReady: ready });
  },

  resetWorkspace: () => {
    set({
      currentWorkspaceId: "chat",
      worktrees: { ...SYSTEM_WORKSPACES },
      workspaceList: [],
      isLoading: false,
      error: null,
    });
  },
});
