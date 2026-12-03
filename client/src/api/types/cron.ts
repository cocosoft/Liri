/**
 * API 请求/响应类型 —— cron 模块
 */

import type { ScheduleMode } from "../../types";

export type { ScheduleMode };

export interface CronTask {
  id: string;
  name: string;
  expression: string;
  description?: string;
  enabled: boolean;
  status: "running" | "idle" | "error";
  /** P2-1：按 Agent 角色执行（缺省 = 纯模型） */
  agentId?: string;
  lastRun?: string;
  nextRun?: string;
  scheduleMode: ScheduleMode;
  silent: boolean;
  everyValue?: number;
  everyUnit?: "minutes" | "hours" | "days";
  atHour?: string;
  atMinute?: string;
}

export interface CronCreateParams {
  name: string;
  expression: string;
  description?: string;
  enabled?: boolean;
  scheduleMode?: ScheduleMode;
  silent?: boolean;
  /** P2-1：按 Agent 角色执行 */
  agentId?: string;
}

export interface CronUpdateParams {
  name?: string;
  expression?: string;
  description?: string;
  enabled?: boolean;
  silent?: boolean;
  /** P2-1：空串 ⇒ 回退纯模型 */
  agentId?: string;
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
