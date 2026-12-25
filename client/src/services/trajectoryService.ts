// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 轨迹调试服务 — 封装 GET /v1/sessions/:id/events
 *
 * M1-7：仅前端调试用，无 Tauri IPC fallback。
 * R-6 修复（2026-08-23）：失败时**抛错**（不再静默返回空）——让调用方
 * （trajectoryStore / streamMessage）区分「加载失败」与「确实无事件」，
 * 避免面板把加载失败误显示为"暂无事件"。所有调用点均已 try/catch。
 */

import type { LiriEvent, LiriEventType } from "../types";
import { http as apiHttp } from "./httpClient";
import { getBackendBaseUrl } from "./backendUrl";
import { createLogger } from "../utils/logger";
import { handleClientError } from "../utils/handleError";
import { getOTelTracing } from "../monitoring/otel";
import { ENDPOINTS } from "./endpoints";

const logger = createLogger("trajectoryService");

export interface SessionEventsQuery {
  fromSeq?: number;
  toSeq?: number;
  /**
   * 向前补页（P1-1，2026-09-22）：只取 `seq < beforeSeq` 的**紧邻一页**（至多 limit 条）。
   * 用于"加载更早的历史"；与 `fromSeq`/`recent` 同时传入时本参数优先。
   */
  beforeSeq?: number;
  types?: LiriEventType[];
  limit?: number;
  /** P8（2026-08-26）：尾部优先——未传 fromSeq 时返回最后 limit 条（日志/轨迹面板显示最近事件） */
  recent?: boolean;
}

export interface LiveTurnProjectionItem {
  id: string;
  role: string;
  content: string;
  toolCallId?: string;
  toolName?: string;
  result?: string;
  completed: boolean;
}

export interface LiveTurnSnapshot {
  turnId: number;
  status: number;
  items: LiveTurnProjectionItem[];
}

export interface SessionEventsResponse {
  events: LiriEvent[];
  tailSeq: number;
  /** 更早方向是否还有事件（向前补页用；与 `hasMore` 对称，P1-1） */
  hasEarlier: boolean;
  hasMore: boolean;
  /** 服务端当前未结束 turn 的有界 live 投影（仅内核承载会话提供） */
  liveTurnSnapshot?: LiveTurnSnapshot | null;
  /** 事件日志切面 revision（与 SessionObservation.eventRevision 同口径） */
  eventRevision?: string;
  /** 事实源标识：kernel / legacy */
  source?: "kernel" | "legacy";
}

/** 事件投影统计（D7，2026-08-24）——后端 EventMessageDeriver.deriveSessionStats 镜像 */
export interface EventSessionStats {
  messageCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
  /** 被应答的工具调用数（同一调用多条结果只计一次） */
  toolResultCount: number;
  /** 重放产生的额外结果条数（审批占位 → 批准后真实结果；可选，兼容旧后端） */
  toolResultReplayCount?: number;
  toolCanceledCount: number;
  toolOrphanCount: number;
  turnCount: number;
  compactionCount: number;
  compactedSourceEventCount: number;
  eventCount: number;
}

export interface SessionObservation {
  sessionId: string;
  generation: number;
  lastSeq: number;
  eventCount: number;
  eventRevision: string;
  summary?: unknown;
  surface?: unknown;
}

export interface SessionFollowOpening {
  observation: SessionObservation;
  liveTurnSnapshot: LiveTurnSnapshot | null;
}

export interface SessionEventTrace {
  seq: number;
  type: string;
  sourceEventSeqs: number[];
  derivedEventSeqs: number[];
  shadowedBy: number[];
  replacedEventSeqs: number[];
  replacedBy?: number;
  replacementChain: number[];
}

export const trajectoryService = {
  /** 获取会话读取切面 opening 快照（Observation + liveTurnSnapshot） */
  getSessionObservation: (sessionId: string): Promise<SessionFollowOpening> => {
    return getOTelTracing().asyncWrap(
      "services:trajectory:getSessionObservation",
      async () => {
        const res = await apiHttp.get<SessionFollowOpening>(
          ENDPOINTS.session.observation(sessionId),
        );
        if (res.ok && res.data) return res.data;
        const msg =
          typeof res.error === "string" && res.error
            ? res.error
            : "获取会话 observation 失败";
        throw new Error(msg);
      },
    );
  },

  /** 获取单事件关系追踪（source/derived/shadowed/替换链） */
  getEventTrace: (
    sessionId: string,
    seq: number,
  ): Promise<SessionEventTrace> => {
    return getOTelTracing().asyncWrap(
      "services:trajectory:getEventTrace",
      async () => {
        const res = await apiHttp.get<SessionEventTrace>(
          ENDPOINTS.session.eventTrace(sessionId, seq),
        );
        if (res.ok && res.data) return res.data;
        const msg =
          typeof res.error === "string" && res.error
            ? res.error
            : "获取事件关系失败";
        throw new Error(msg);
      },
    );
  },

  /**
   * 获取会话事件流。
   * 失败时抛出错误（调用方区分失败与空）；正常时返回事件流。
   */
  getEvents: (
    sessionId: string,
    query?: SessionEventsQuery,
  ): Promise<SessionEventsResponse> => {
    return getOTelTracing().asyncWrap(
      "services:trajectory:getEvents",
      async () => {
        try {
          const params: Record<string, string> = {};
          if (query?.fromSeq !== undefined)
            params.fromSeq = String(query.fromSeq);
          if (query?.toSeq !== undefined) params.toSeq = String(query.toSeq);
          if (query?.beforeSeq !== undefined)
            params.beforeSeq = String(query.beforeSeq);
          if (query?.types && query.types.length > 0)
            params.types = query.types.join(",");
          if (query?.limit !== undefined) params.limit = String(query.limit);
          if (query?.recent) params.recent = "1";

          const res = await apiHttp.get<SessionEventsResponse>(
            ENDPOINTS.session.events(sessionId),
            { params },
          );
          if (res.ok && res.data) {
            return res.data;
          }
          const msg =
            typeof res.error === "string" && res.error
              ? res.error
              : "获取会话事件流失败";
          logger.warn("获取会话事件流失败", { sessionId, error: msg });
          throw new Error(msg);
        } catch (e) {
          handleClientError(e, {
            module: "services:trajectory",
            action: "getEvents",
          });
          throw e;
        }
      },
    );
  },

  /** 获取会话事件投影统计（D7，2026-08-24） */
  getSessionStats: (sessionId: string): Promise<EventSessionStats> => {
    return getOTelTracing().asyncWrap(
      "services:trajectory:getSessionStats",
      async () => {
        try {
          const res = await apiHttp.get<EventSessionStats>(
            ENDPOINTS.session.stats(sessionId),
          );
          if (res.ok && res.data) {
            return res.data;
          }
          const msg =
            typeof res.error === "string" && res.error
              ? res.error
              : "获取会话统计失败";
          logger.warn("获取会话统计失败", { sessionId, error: msg });
          throw new Error(msg);
        } catch (e) {
          handleClientError(e, {
            module: "services:trajectory",
            action: "getSessionStats",
          });
          throw e;
        }
      },
    );
  },

  /** 导出会话事件（P7，2026-08-25）：下载 jsonl/json 文件 */
  exportEvents: (
    sessionId: string,
    format: "jsonl" | "json" = "jsonl",
  ): void => {
    try {
      const url = `${getBackendBaseUrl()}${ENDPOINTS.session.eventsExport(
        sessionId,
      )}?format=${format}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = `events-${sessionId}.${format}`;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      handleClientError(e, {
        module: "services:trajectory",
        action: "exportEvents",
      });
    }
  },
};
