/**
 * 后台任务服务：定时任务 + 梦境日志 API
 *
 * 由 cronService + dreamService 归并（GR15-001）。
 * 提供定时任务 CRUD（/v1/cron/*）与伙伴梦境日志（/v1/buddy/dreams）API 调用。
 */

import type { CronTask, DreamLogResponse } from "../types";
import type { CronRunLogEntry, CronRunLogPage } from "../api/types/cron";
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export interface CronSchedulerStatus {
  running: boolean;
  lastTickAt?: number;
  activeJobs: number;
  totalJobs: number;
  uptimeMs: number;
  deliveryLimits?: {
    minDeliveryIntervalMs: number;
    newTargetMinDeliveryIntervalMs: number;
    manualRunCooldownMs: number;
  };
}

export const cronService = {
  list: async (): Promise<CronTask[]> => {
    return http.get<CronTask[]>(ENDPOINTS.cron.base);
  },

  getStatus: async (): Promise<CronSchedulerStatus> => {
    return http.get<CronSchedulerStatus>(ENDPOINTS.cron.status);
  },

  create: async (
    task: Record<string, unknown> & Omit<Partial<CronTask>, "id" | "status">,
  ): Promise<CronTask> => {
    return http.post<CronTask>(ENDPOINTS.cron.base, task);
  },

  update: async (
    id: string,
    updates: Record<string, unknown>,
  ): Promise<CronTask> => {
    return http.put<CronTask>(ENDPOINTS.cron.byId(id), updates);
  },

  delete: async (id: string): Promise<void> => {
    return http.delete<void>(ENDPOINTS.cron.byId(id));
  },

  toggle: async (id: string, enabled: boolean): Promise<CronTask> => {
    return http.put<CronTask>(ENDPOINTS.cron.byId(id), { enabled });
  },

  runNow: async (id: string): Promise<void> => {
    return http.post<void>(ENDPOINTS.cron.run(id));
  },

  getRuns: async (params?: {
    jobId?: string;
    limit?: number;
    offset?: number;
    status?: CronRunLogEntry["status"];
  }): Promise<CronRunLogPage> => {
    const qs = new URLSearchParams();
    if (params?.jobId) qs.set("jobId", params.jobId);
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    if (params?.status) qs.set("status", params.status);
    const query = qs.toString();
    return http.get<CronRunLogPage>(
      `${ENDPOINTS.cron.runs}${query ? `?${query}` : ""}`,
    );
  },

  getJobHistory: async (
    id: string,
    params?: {
      limit?: number;
      offset?: number;
      status?: CronRunLogEntry["status"];
    },
  ): Promise<CronRunLogPage> => {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.offset !== undefined) qs.set("offset", String(params.offset));
    if (params?.status) qs.set("status", params.status);
    const query = qs.toString();
    return http.get<CronRunLogPage>(
      `${ENDPOINTS.cron.history(id)}${query ? `?${query}` : ""}`,
    );
  },

  previewSchedule: async (
    input: Record<string, unknown>,
  ): Promise<{ nextRunAt?: string; schedule?: unknown }> => {
    return http.post<{ nextRunAt?: string; schedule?: unknown }>(
      ENDPOINTS.cron.preview,
      input,
    );
  },

  deleteEnded: async (): Promise<{ deleted: number }> => {
    return http.delete<{ deleted: number }>(ENDPOINTS.cron.ended);
  },
};

export const dreamService = {
  getDreamLogs: async (
    limit: number = 50,
    offset: number = 0,
    type?: string,
  ): Promise<DreamLogResponse> => {
    const params = new URLSearchParams();
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    if (type) {
      params.set("type", type);
    }
    return http.get<DreamLogResponse>(
      `${ENDPOINTS.buddy.dreams}?${params.toString()}`,
    );
  },
};

/** 后台任务失败提醒条目（§9.3 阶段 2） */
export interface TaskAlert {
  task: string;
  phase: "fail" | "skip";
  streak: number;
  status: string;
  lastAt: number;
}

/** 后台任务运行状况（Dream 记忆整理 + Buddy 成长） */
export interface BackgroundStatus {
  dream: {
    stats: {
      totalCompleted: number;
      totalFailed: number;
      totalSessions: number;
      totalInsights: number;
      lastDreamAt: number | null;
    };
    recentLogs: Array<{
      id: string;
      type: string;
      summary: string;
      sessionsCount: number;
      insightsGenerated: number;
      timestamp: number;
    }>;
  };
  buddyGrowth: {
    totalCompleted: number;
    totalSessions: number;
    /** 用户对话轮数（Buddy 成长 sessions_100 里程碑的基数，与 totalSessions 相互独立） */
    userSessions: number;
    totalInsights: number;
    consecutiveDays: number;
    taskCompletionCount: number;
    totalTaskExp: number;
    unlockedAchievements: string[];
  };
  alerts: TaskAlert[];
  generatedAt: number;
}

export const backgroundStatusService = {
  getStatus: async (): Promise<BackgroundStatus> => {
    return http.get<BackgroundStatus>(ENDPOINTS.background.status);
  },
};

// ========== §十 阶段 D：状态机聚合（/v1/state/all） ==========

export interface StateMachineInfo {
  id: string;
  state: string;
  isTerminal: boolean;
  isActive: boolean;
  history: Array<{
    from: string;
    to: string;
    reason?: string;
    timestamp: number;
  }>;
}

export interface StateAllResponse {
  generatedAt: number;
  machines: StateMachineInfo[];
}

export const stateMachineService = {
  getStateAll: async (): Promise<StateAllResponse> => {
    return http.get<StateAllResponse>(ENDPOINTS.state.all);
  },
};
