import type { AgentTask } from "../types";
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { getOTelTracing } from "../monitoring/otel";
import { handleClientError } from "../utils/handleError";
import i18n from "../i18n";

export interface AgentProgress {
  agentId: string;
  state: string;
  progress: number;
  message: string;
}

export interface AgentTaskCreateParams {
  name: string;
  description?: string;
  prompt?: string;
  priority?: "high" | "medium" | "low";
  subagentType?: string;
  runInBackground?: boolean;
  metadata?: Record<string, unknown>;
}

export interface AgentTaskUpdateParams {
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export type AgentTaskCreateParamsRecord = Record<string, unknown> &
  AgentTaskCreateParams;

export const agentService = {
  listTasks: (): Promise<AgentTask[]> => {
    return getOTelTracing().asyncWrap("services:agent:listTasks", async () => {
      try {
        return await http.get<AgentTask[]>(ENDPOINTS.agentTasks.base);
      } catch (e) {
        handleClientError(e, { module: "services:agent", action: "listTasks" });
        throw e;
      }
    });
  },

  getTask: async (id: string): Promise<AgentProgress> => {
    try {
      return await http.get<AgentProgress>(ENDPOINTS.agentTasks.byId(id));
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "getTask" });
      throw e;
    }
  },

  getTaskLogs: async (id: string): Promise<string[]> => {
    try {
      return await http.get<string[]>(ENDPOINTS.agentTasks.logs(id));
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "getTaskLogs" });
      throw e;
    }
  },

  createTask: async (params: AgentTaskCreateParams): Promise<AgentTask> => {
    try {
      return await http.post<AgentTask>(
        ENDPOINTS.agentTasks.base,
        params as unknown as Record<string, unknown>,
      );
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "createTask" });
      throw e;
    }
  },

  executeTask: (
    name: string,
    params?: Record<string, unknown>,
  ): Promise<AgentTask> => {
    return getOTelTracing().asyncWrap(
      "services:agent:executeTask",
      async () => {
        try {
          return await http.post<AgentTask>(ENDPOINTS.agentTasks.execute, {
            name,
            ...params,
          });
        } catch (e) {
          handleClientError(e, {
            module: "services:agent",
            action: "executeTask",
          });
          throw e;
        }
      },
    );
  },

  updateTask: async (
    id: string,
    params: AgentTaskUpdateParams,
  ): Promise<AgentTask | null> => {
    try {
      return await http.put<AgentTask>(ENDPOINTS.agentTasks.byId(id), params);
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "updateTask" });
      throw e;
    }
  },

  deleteTask: async (id: string): Promise<void> => {
    try {
      await http.delete<void>(ENDPOINTS.agentTasks.byId(id));
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "deleteTask" });
      throw e;
    }
  },

  cancelTask: async (id: string): Promise<void> => {
    try {
      const result = await http.post<{ success?: boolean }>(
        ENDPOINTS.agentTasks.cancel(id),
      );
      if (result && result.success === false) {
        throw new Error(i18n.t("agent.cancelTaskFailed"));
      }
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "cancelTask" });
      throw e;
    }
  },

  listTaskHistory: async (): Promise<AgentTask[]> => {
    try {
      return await http.get<AgentTask[]>(ENDPOINTS.agentTasks.history);
    } catch (e) {
      handleClientError(e, {
        module: "services:agent",
        action: "listTaskHistory",
      });
      throw e;
    }
  },

  /** 获取任务审计日志 */
  getTaskAuditLogs: async (
    taskId: string,
  ): Promise<
    Array<{
      taskId: string;
      eventType: string;
      oldStatus: string | null;
      newStatus: string;
      timestamp: number;
    }>
  > => {
    try {
      return await http.get(ENDPOINTS.agentTasks.audit(taskId));
    } catch (e) {
      handleClientError(e, {
        module: "services:agent",
        action: "getTaskAuditLogs",
      });
      throw e;
    }
  },

  /** 恢复 LOST 任务 */
  recoverTask: async (
    taskId: string,
  ): Promise<{ success: boolean; taskId: string }> => {
    try {
      return await http.post<{ success: boolean; taskId: string }>(
        ENDPOINTS.agentTasks.recover(taskId),
      );
    } catch (e) {
      handleClientError(e, { module: "services:agent", action: "recoverTask" });
      throw new Error(i18n.t("agent.recoverTaskFailed"));
    }
  },

  /** 获取任务状态（后端 TaskState） */
  getTaskState: async (
    taskId: string,
  ): Promise<{
    id: string;
    type: string;
    status: string;
    description: string;
    startTime: number;
    endTime?: number;
    toolUseCount: number;
    tokenCount: number;
    outputFile: string;
    error?: string;
  } | null> => {
    try {
      return await http.get(ENDPOINTS.agentTasks.state(taskId));
    } catch (e) {
      handleClientError(e, {
        module: "services:agent",
        action: "getTaskState",
      });
      throw e;
    }
  },

  /** 获取任务输出内容 */
  getTaskOutput: async (taskId: string): Promise<string> => {
    try {
      return await http.get<string>(ENDPOINTS.agentTasks.output(taskId));
    } catch (e) {
      handleClientError(e, {
        module: "services:agent",
        action: "getTaskOutput",
      });
      throw e;
    }
  },

  /** 向 Agent 任务发送对话消息 */
  sendChatMessage: async (taskId: string, message: string): Promise<string> => {
    try {
      return await http.post<string>(ENDPOINTS.agentTasks.chat(taskId), {
        message,
      });
    } catch (e) {
      handleClientError(e, {
        module: "services:agent",
        action: "sendChatMessage",
      });
      throw e;
    }
  },
};
