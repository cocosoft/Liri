/**
 * Agent List Slice — 智能体任务列表 CRUD + 执行
 *
 * Phase 3: 从 agentStore.ts 拆分出任务列表管理（Domain A）。
 * 与 AgentDetailStore 并行运行，通过 useAgentStore (index.ts) 联动同步。
 *
 * P3（08-09）：订阅 SSE task:progress / task:completed 事件实现实时更新，
 * 消除轮询与 SSE 双通道竞态。SSE 更新后 5s 内轮询不覆盖同任务。
 */

import { create } from "zustand";
import type { AgentTask, AgentProgress } from "@/types";
import { agentService } from "@/services/agentService";
import { sseService } from "@/services/sseService";
import { createLogger } from "@/utils/logger";
import { handleClientError } from "@/utils/handleError";

const logger = createLogger("stores:agentList");

// ─── SSE → 轮询竞态防护 ──────────────────────────

/** SSE 最近更新过的任务 ID → 时间戳，5s 内轮询不覆盖 */
const sseUpdatedTasks = new Map<string, number>();
const SSE_GUARD_WINDOW_MS = 5000;

/** 取消在途任务 ID（issue #395：防双击/并发重复 POST /cancel） */
const cancellingTaskIds = new Set<string>();

/** 删除在途任务 ID（issue #520：防双击/并发重复 DELETE） */
const deletingTaskIds = new Set<string>();

/** 恢复在途任务 ID（issue #569：防双击/并发重复 POST /recover） */
const recoveringTaskIds = new Set<string>();

/** 进度请求序号：仅最新请求可写/清空 taskProgress（issue #803） */
let progressRequestSeq = 0;

/** 列表请求序号：仅最新请求可写 tasks/error/isLoading（issue #815） */
let listRequestSeq = 0;

/** 本地任务写成功后作废在途列表请求，避免旧快照覆盖本地状态（issue #838） */
function invalidateInFlightListLoad(): void {
  listRequestSeq += 1;
}

function isRecentlyUpdatedBySse(taskId: string): boolean {
  const ts = sseUpdatedTasks.get(taskId);
  return ts !== undefined && Date.now() - ts < SSE_GUARD_WINDOW_MS;
}

// ─── 接口 ─────────────────────────────────────────

export interface AgentListSlice {
  tasks: AgentTask[];
  isLoading: boolean;
  error: string | null;
  taskProgress: AgentProgress | null;

  loadTasks: (options?: { silent?: boolean }) => Promise<void>;
  createTask: (params: {
    name: string;
    description?: string;
    prompt?: string;
    priority?: "high" | "medium" | "low";
    metadata?: Record<string, unknown>;
  }) => Promise<void>;
  executeTask: (
    name: string,
    params?: Record<string, unknown>,
  ) => Promise<boolean>;
  updateTask: (
    id: string,
    params: { name?: string; description?: string },
  ) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
  recoverTask: (id: string) => Promise<void>;
  cancelTask: (id: string) => Promise<void>;
  getTaskProgress: (id: string) => Promise<AgentProgress | null>;
}

// ─── Store 实现 ──────────────────────────────────

export const useAgentListStore = create<AgentListSlice>((set, get) => ({
  tasks: [],
  isLoading: false,
  error: null,
  taskProgress: null,

  /** 加载任务列表（silent=true 用于后台轮询：不置 loading、不清空错误） */
  loadTasks: async (options) => {
    const silent = options?.silent === true;
    const seq = ++listRequestSeq;
    if (!silent) set({ isLoading: true, error: null });
    try {
      const tasks = await agentService.listTasks();
      if (seq !== listRequestSeq) return;
      // P3：合并 SSE 已更新的任务（5s 窗口内不覆盖）
      const current = get().tasks;
      const merged = tasks.map((t) => {
        if (isRecentlyUpdatedBySse(t.id)) {
          const existing = current.find((c) => c.id === t.id);
          return existing ?? t;
        }
        return t;
      });
      if (silent) {
        set({ tasks: merged, isLoading: false });
      } else {
        set({ tasks: merged, isLoading: false, error: null });
      }
      logger.debug("任务列表加载完成", { count: tasks.length });
    } catch (e) {
      if (seq !== listRequestSeq) return;
      handleClientError(e, {
        module: "stores:agent:list",
        action: "loadTasks",
      });
      const error = String(e);
      if (!silent) {
        set({ error, isLoading: false });
      } else {
        set({ isLoading: false });
      }
      logger.error("任务列表加载失败", { error });
    }
  },

  /** 创建任务 */
  createTask: async (params) => {
    set({ error: null });
    try {
      const task = await agentService.createTask({
        name: params.name,
        description: params.description,
        prompt: params.prompt,
        priority: params.priority,
        metadata: params.metadata,
      });
      invalidateInFlightListLoad();
      set({ tasks: [task, ...get().tasks], isLoading: false });
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "createTask",
      });
      set({ error: String(e) });
    }
  },

  /** 执行任务（返回是否成功受理，供页面决定是否清空输入） */
  executeTask: async (name, params) => {
    set({ error: null });
    try {
      const task = await agentService.executeTask(name, params);
      // W14 修复：去重——SSE 兜底可能已把执行中任务插入列表头，直接插头会产生重复项
      invalidateInFlightListLoad();
      set({
        tasks: [task, ...get().tasks.filter((t) => t.id !== task.id)],
        isLoading: false,
      });
      return true;
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "executeTask",
      });
      set({ error: String(e) });
      return false;
    }
  },

  /** 更新任务 */
  updateTask: async (id, params) => {
    set({ error: null });
    try {
      const updated = await agentService.updateTask(id, params);
      if (updated) {
        invalidateInFlightListLoad();
        set({
          tasks: get().tasks.map((t) => (t.id === id ? updated : t)),
          isLoading: false,
        });
      }
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "updateTask",
      });
      set({ error: String(e) });
    }
  },

  /** 删除任务（同一任务在途时忽略重复调用，issue #520） */
  deleteTask: async (id) => {
    if (deletingTaskIds.has(id)) return;
    deletingTaskIds.add(id);
    set({ error: null });
    try {
      await agentService.deleteTask(id);
      invalidateInFlightListLoad();
      set((state) => ({
        tasks: state.tasks.filter((t) => t.id !== id),
        taskProgress:
          state.taskProgress?.agentId === id ? null : state.taskProgress,
        isLoading: false,
      }));
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "deleteTask",
      });
      set({ error: String(e) });
    } finally {
      deletingTaskIds.delete(id);
    }
  },

  /** 恢复 LOST 任务（同任务在途防重，成功后本地更新为 pending，issue #569） */
  recoverTask: async (id) => {
    if (recoveringTaskIds.has(id)) return;
    recoveringTaskIds.add(id);
    set({ error: null });
    try {
      await agentService.recoverTask(id);
      invalidateInFlightListLoad();
      set((state) => ({
        tasks: state.tasks.map((t) =>
          t.id === id
            ? { ...t, status: "pending" as const, error: undefined }
            : t,
        ),
        isLoading: false,
      }));
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "recoverTask",
      });
      set({ error: String(e) });
    } finally {
      recoveringTaskIds.delete(id);
    }
  },

  /** 取消任务（同一任务在途时忽略重复调用，issue #395） */
  cancelTask: async (id) => {
    if (cancellingTaskIds.has(id)) return;
    cancellingTaskIds.add(id);
    try {
      await agentService.cancelTask(id);
      invalidateInFlightListLoad();
      set((state) => ({
        error: null,
        tasks: state.tasks.map((t) =>
          t.id === id ? { ...t, status: "killed" as const } : t,
        ),
        taskProgress:
          state.taskProgress?.agentId === id ? null : state.taskProgress,
        isLoading: false,
      }));
    } catch (e) {
      handleClientError(e, {
        module: "stores:agent:list",
        action: "cancelTask",
      });
      set({ error: String(e) });
    } finally {
      cancellingTaskIds.delete(id);
    }
  },

  /** 获取任务进度（失败只记录日志并收敛旧快照，不污染全局 error，issue #522；仅最新请求生效 #803） */
  getTaskProgress: async (id) => {
    const seq = ++progressRequestSeq;
    try {
      const progress = await agentService.getTask(id);
      if (seq !== progressRequestSeq) return progress;
      set({ taskProgress: progress });
      return progress;
    } catch (e) {
      if (seq !== progressRequestSeq) return null;
      handleClientError(e, {
        module: "stores:agent:list",
        action: "getTaskProgress",
      });
      set((state) => ({
        taskProgress:
          state.taskProgress?.agentId === id ? null : state.taskProgress,
      }));
      return null;
    }
  },
}));

// ─── SSE 事件订阅（实时更新，消除轮询延迟） ──────────

/**
 * P3（08-09）：订阅 SSE task:progress / task:completed 事件，
 * 实现任务状态实时更新。轮询作为 SSE 断连后的兜底。
 */

interface TaskEventPayload {
  taskId?: string;
  sessionId?: string;
  status?: string;
  stepDesc?: string;
  planId?: string;
}

sseService.on("task:progress", (data: Record<string, unknown>) => {
  const payload = data as TaskEventPayload;
  if (!payload.taskId) return;

  const state = useAgentListStore.getState();
  const task = state.tasks.find((t) => t.id === payload.taskId);
  if (!task) return;

  // 更新任务状态为 running + 进度描述
  sseUpdatedTasks.set(payload.taskId, Date.now());
  useAgentListStore.setState({
    tasks: state.tasks.map((t) =>
      t.id === payload.taskId
        ? {
            ...t,
            status: "running" as const,
            description: payload.stepDesc ?? t.description,
          }
        : t,
    ),
  });
});

sseService.on("task:completed", (data: Record<string, unknown>) => {
  const payload = data as TaskEventPayload;
  if (!payload.taskId) return;

  const state = useAgentListStore.getState();
  const task = state.tasks.find((t) => t.id === payload.taskId);
  if (!task) return;

  // 更新任务状态为 completed
  sseUpdatedTasks.set(payload.taskId, Date.now());
  useAgentListStore.setState({
    tasks: state.tasks.map((t) =>
      t.id === payload.taskId
        ? {
            ...t,
            status:
              payload.status === "failed"
                ? ("failed" as const)
                : ("completed" as const),
          }
        : t,
    ),
  });
});
