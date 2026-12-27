/**
 * Agent Detail Slice — 智能体任务详情 + 日志
 *
 * Phase 3: 从 agentStore.ts 拆分出任务详情管理（Domain B）。
 * 与 AgentListStore 并行运行，通过 useAgentStore (index.ts) 联动同步。
 */

import { create } from "zustand";
import type { AgentTask } from "@/types";
import { agentService } from "@/services/agentService";
import { createLogger } from "@/utils/logger";
import { handleClientError } from "@/utils/handleError";

const logger = createLogger("stores:agentDetail");

/** 日志请求序号：仅允许最新请求落 state，避免快速切换任务时旧响应覆盖新日志 */
let logsRequestSeq = 0;

// ─── 接口 ─────────────────────────────────────────

export interface AgentDetailSlice {
  selectedTask: AgentTask | null;
  taskLogs: string[];
  taskLogsError: string | null;

  selectTask: (task: AgentTask | null) => void;
  getTaskLogs: (id: string) => Promise<void>;
  /** 同步 selectedTask（供 AgentListStore update/delete/cancel 后联动） */
  syncSelectedTask: (updated: AgentTask | null) => void;
}

// ─── Store 实现 ──────────────────────────────────

export const useAgentDetailStore = create<AgentDetailSlice>((set, get) => ({
  selectedTask: null,
  taskLogs: [],
  taskLogsError: null,

  /** 选中任务并加载日志 */
  selectTask: (task) => {
    if (task) {
      set({ selectedTask: task });
      get().getTaskLogs(task.id);
    } else {
      logsRequestSeq += 1;
      set({ selectedTask: null, taskLogs: [], taskLogsError: null });
    }
  },

  /** 获取任务日志 */
  getTaskLogs: async (id) => {
    const seq = ++logsRequestSeq;
    set({ taskLogs: [], taskLogsError: null });
    try {
      const logs = await agentService.getTaskLogs(id);
      if (seq !== logsRequestSeq) return;
      set({ taskLogs: logs, taskLogsError: null });
      logger.debug("任务日志加载完成", { taskId: id, logCount: logs.length });
    } catch (e) {
      if (seq !== logsRequestSeq) return;
      handleClientError(e, {
        module: "stores:agent:config",
        action: "getTaskLogs",
      });
      logger.error("任务日志加载失败", { taskId: id, error: String(e) });
      set({ taskLogsError: e instanceof Error ? e.message : String(e) });
    }
  },

  /** 同步 selectedTask（external sync） */
  syncSelectedTask: (updated) => {
    if (updated === null) {
      logsRequestSeq += 1;
      set({ selectedTask: null, taskLogs: [], taskLogsError: null });
      return;
    }
    set({ selectedTask: updated });
  },
}));
