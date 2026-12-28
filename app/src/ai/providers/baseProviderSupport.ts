/**
 * BaseAIProvider 顶层辅助/默认配置（P3-3 #1824/#1826 自 BaseAIProvider.ts 抽出）
 */
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
} from '../models/types';
import type {
  AIProvider,
  ChatOptions,
  ProviderCapabilities,
  ProviderConfig,
  ProviderValidationResult,
  ThinkingProviderChunk,
} from './AIProvider';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { shouldLogLatencyAtInfo } from './providerLatencyNotice.js';
import {
  parseToolCallArguments,
  type PendingToolCall,
} from './streamToolCalls';
import { MS_PER_SECOND } from '@openliri/infra/constants';
import { resolveModelRoute, RouteKey } from '../router/resolveModelRoute.js';
import type { RouteKey as RouteKeyType } from '@openliri/infra/utils/aiContract/routes';
import type { TaskType } from '../modelRouter';
import { TransportProviderAdapter } from '../transports/TransportProviderAdapter';

const logger = getLogger('ai:baseProvider');

/**
 * P2-1（2026-11-04）：逐请求延迟日志的「慢」阈值（**低于阈值只进 debug**）。
 *
 * 真机窗口（`since=2026-11-04T04:00Z`）分布与保留比例：
 * TTFB p95 1 366ms ⇒ 取 2s（保留 ≈2.6%）；流式 p95 5 557ms ⇒ 取 5s（≈7%）；
 * 非流 p95 16 869ms ⇒ 取 15s（≈5.5%）。**失败一律 INFO**（见 `shouldLogLatencyAtInfo`）。
 */
export const TTFB_SLOW_NOTICE = 2 * MS_PER_SECOND;
export const STREAM_SLOW_NOTICE = 5 * MS_PER_SECOND;
export const CHAT_SLOW_NOTICE = 15 * MS_PER_SECOND;

/**
 * N-12（2026-11-06 真机）：流式读取的**内部重试预算**，必须对齐调用方的看门狗。
 *
 * 真机：回合卡住约 4 分钟——provider 内部连续重试（块间 90s×3=270s / 首块 120s×3=360s）
 * 活过了 `streamMessageFlow` 的超时（块间空闲竞速 120s、TTFB 硬超时 300s）⇒ 调用方早已
 * 放弃并重发，被放弃的流仍在后台"第 2/3 次重试"（孤儿重试 + 日志噪音 + 白等）。
 *
 * 对齐口径：
 * - 首块（TTFB）：调用方预算 300s ⇒ 最多 1 次重试（120s×2 = 240s < 300s）；
 * - 块间：调用方预算 120s ⇒ **不再内部重试**（90s 一次即报错，把重试权交回上层）。
 *
 * @param isFirstChunk 是否首个 chunk（TTFB 阶段）
 * @param timeoutRetries 调用方/默认的期望重试次数（本函数只做上限收敛）
 */
export function resolveStreamReadRetryBudget(
  isFirstChunk: boolean,
  timeoutRetries: number
): number {
  if (!isFirstChunk) return 0;
  return Math.min(Math.max(0, timeoutRetries), 1);
}

/**
 * `provider 聊天完成` 日志的结束原因载荷（2026-11-28）。
 *
 * 真机排查（`session_mwz477wj251057474e`）：该日志只有 provider/elapsedMs/attempts，
 * 出问题时**无法判定**上游是否因输出上限结束，只能事后跨全量日志反推（结论：全链路
 * 零处 `length`，"被截断"是旧文案的默认假设）。这里把归一化值（`stop_reason`）与
 * 上游原始值（`raw_stop_reason`）一并带上，便于一眼归因。
 *
 * 非 `ChatResponse` 的返回值（泛型 `T` / 测试替身）⇒ 如实记 `unknown`，不臆造。
 */
export function describeChatFinishReason(result: unknown): {
  finishReason: string;
  rawFinishReason?: string;
} {
  const r = (result ?? {}) as {
    stop_reason?: unknown;
    raw_stop_reason?: unknown;
    finishReason?: unknown;
  };
  const normalized =
    typeof r.stop_reason === 'string'
      ? r.stop_reason
      : typeof r.finishReason === 'string'
        ? r.finishReason
        : 'unknown';
  const raw =
    typeof r.raw_stop_reason === 'string' ? r.raw_stop_reason : undefined;
  return raw
    ? { finishReason: normalized, rawFinishReason: raw }
    : { finishReason: normalized };
}

/**
 * readStreamChunkWithTimeout 的流读取诊断状态（按 reader 隔离，
 * 避免同一 provider 实例并发流时状态交叉）
 */
export const streamReadState = new WeakMap<
  ReadableStreamDefaultReader<Uint8Array>,
  {
    chunkCount: number;
    lastChunkAt: number;
    startedAt: number;
    /** 最近一块与上一块的间隔（ms），排查"是否有数据但极慢"与"完全挂起"的差异 */
    lastIntervalMs: number;
    /** 当前轮 read 的连续无数据超时次数（读回数据即清零） */
    strikes: number;
  }
>();

/** TaskType → RouteKey 映射，用于 resolveModel 中的任务类型路由 */
export const TASK_TO_ROUTE: Record<string, RouteKeyType> = {
  chat: RouteKey.CHAT,
  agent: RouteKey.AGENT,
  scheduled: RouteKey.SCHEDULED,
  coding: RouteKey.CODING,
  translation: RouteKey.TRANSLATION,
};

// ============================================================
// SSE 格式枚举
// ============================================================

/** SSE 流式响应格式类型 */
export enum SSEFormat {
  OPENAI = 'openai',
  ANTHROPIC = 'anthropic',
  GOOGLE = 'google',
}

// ============================================================
// BaseProviderOptions
// ============================================================

/** Provider 构造选项（替代旧的 ProviderConfig 首参） */
export interface BaseProviderOptions {
  /** Provider 唯一标识 */
  providerId: string;
  /** 显示名称 */
  displayName: string;
  /** 默认 Base URL */
  defaultBaseUrl?: string;
  /** 环境变量 API Key 名称（如 'DEEPSEEK_API_KEY'） */
  envApiKey?: string;
  /** Transport 适配器 */
  transport?: TransportProviderAdapter;
  /** 默认解析的 TaskType */
  defaultTaskType?: TaskType;
  /** 默认模型 ID（resolveModel 回退链最高优先级） */
  defaultModel?: string;
}

// ============================================================
// PendingToolCall（流式 tool_calls 分片累积）
// ------------------------------------------------------------
// 2026-11-23（R02-002）：类型定义已收敛到 `streamToolCalls.ts`（本文件曾再定义一份逐字
// 相同的 `PendingToolCall` ⇒ 同名类型两处定义，字段漂移时编译期不报错）。此处只做类型导入。
// ============================================================

// ============================================================
// 重试配置
// ============================================================

/** 指数退避重试配置 */
export interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
};

// ============================================================
// BaseAIProvider（抽象类）
// ============================================================
