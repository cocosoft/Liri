/**
 * API 请求/响应类型 —— cron 模块
 */

import type { CronTask, ScheduleMode } from "../../types";

// R02 数据模型统一（Phase 3）：CronTask 单一事实源在 `client/src/types/project.ts`，此处不再重复定义。
export type { CronTask, ScheduleMode };

export interface CronCreateParams {
  name: string;
  expression?: string;
  description?: string;
  enabled?: boolean;
  scheduleMode?: ScheduleMode;
  silent?: boolean;
  /** P2-1：按 Agent 角色执行 */
  agentId?: string;
  target?:
    { kind: "session"; sessionId: string } | { kind: "new_once" | "new" };
  everyValue?: number;
  everyUnit?: "minutes" | "hours" | "days";
  atHour?: string;
  atMinute?: string;
  atDate?: string;
  atSecond?: string;
  time?: string;
  weekdays?: number[];
  dayOfMonth?: number;
  deliver?: string;
}

export interface CronUpdateParams {
  name?: string;
  expression?: string;
  description?: string;
  prompt?: string;
  enabled?: boolean;
  scheduleMode?: ScheduleMode;
  silent?: boolean;
  /** P2-1：空串 ⇒ 回退纯模型 */
  agentId?: string;
  target?:
    { kind: "session"; sessionId: string } | { kind: "new_once" | "new" };
  everyValue?: number;
  everyUnit?: "minutes" | "hours" | "days";
  atHour?: string;
  atMinute?: string;
  atDate?: string;
  atSecond?: string;
  time?: string;
  weekdays?: number[];
  dayOfMonth?: number;
  expectedUpdatedAt?: number;
}

export interface CronExecutionRecord {
  id: string;
  jobId: string;
  startTime: number;
  endTime?: number;
  status: "completed" | "failed" | "running";
  outputPreview?: string;
  error?: string;
}

export interface CronRetryConfig {
  maxRetries: number;
  backoffMs: number;
  jitter: boolean;
}

/** 真实运行日志条目（`GET /v1/cron/runs`，Task 0-2） */
export interface CronRunLogEntry {
  id: string;
  jobId: string;
  ts: number;
  action: "finished";
  status: "ok" | "failed";
  error?: string;
  summary?: string;
  /** Task 2-2：触发时指令快照 */
  prompt?: string;
  sessionId?: string;
  sessionKey?: string;
  runAtMs: number;
  /** 计划发生时刻（scheduledAt，区别于实际开始 runAtMs） */
  scheduledAtMs?: number;
  durationMs?: number;
  nextRunAtMs?: number;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  deliveryStatus?: string;
  deliveryError?: string;
}

export interface CronRunLogPage {
  entries: CronRunLogEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}
