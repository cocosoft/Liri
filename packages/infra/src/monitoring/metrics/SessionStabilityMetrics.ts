// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话稳定性指标（Task 7，2026-12-31）。
 *
 * 复用既有 `MetricsService`（不新建指标体系，CS01）：指标经 `MetricsBridge`
 * 桥接到 OTel，也可通过 `MetricsService.getMetric/getAllMetrics` 查询。
 *
 * 指标名（与验收口径一致）：
 * - `session_abort_total{reason}`
 * - `session_mutex_wait_ms`
 * - `session_finalize_duration_ms`
 * - `session_attach_recovered_total`
 * - `expected_abort_errors_total`（门禁期望 0：仅当预期中止被误计入错误时才应增加）
 * - `session_active_spans_stale`（门禁期望 0）
 * - `session_vite_watch_crash`（dev 门禁）
 */
import { getMetricsService } from './MetricsService.js';
import type {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
} from './MetricsService.js';
import { getOTelTracing } from '../otel/OTelTracing.js';

export const SESSION_STABILITY_METRIC_NAMES = {
  abortTotal: 'session_abort_total',
  mutexWaitMs: 'session_mutex_wait_ms',
  finalizeDurationMs: 'session_finalize_duration_ms',
  attachRecoveredTotal: 'session_attach_recovered_total',
  expectedAbortErrorsTotal: 'expected_abort_errors_total',
  activeSpansStale: 'session_active_spans_stale',
  viteWatchCrash: 'session_vite_watch_crash',
} as const;

export interface SessionStabilitySnapshot {
  abortByReason: Record<string, number>;
  mutexWaitMs: { count: number; sum: number; buckets: Record<string, number> } | null;
  finalizeDurationMs: {
    count: number;
    sum: number;
    buckets: Record<string, number>;
  } | null;
  attachRecoveredTotal: number;
  expectedAbortErrorsTotal: number;
  activeSpansStale: number;
  viteWatchCrash: number;
}

function getOrCreateCounter(
  name: string,
  description: string,
  labels?: Record<string, string>
): CounterMetric {
  const service = getMetricsService();
  const existing = service.getMetric(name, labels) as CounterMetric | undefined;
  if (existing) return existing;
  return service.createCounter({ name, description, labels });
}

/** 会话稳定性耗时指标统一使用毫秒级分桶（与 *_ms 口径一致） */
const SESSION_MS_BUCKETS = [
  '10',
  '50',
  '100',
  '250',
  '500',
  '1000',
  '2000',
  '5000',
  '10000',
  '30000',
];

function getOrCreateHistogram(
  name: string,
  description: string
): HistogramMetric {
  const service = getMetricsService();
  const existing = service.getMetric(name) as HistogramMetric | undefined;
  if (existing) return existing;
  return service.createHistogram({
    name,
    description,
    buckets: SESSION_MS_BUCKETS,
  });
}

function getOrCreateGauge(name: string, description: string): GaugeMetric {
  const service = getMetricsService();
  const existing = service.getMetric(name) as GaugeMetric | undefined;
  if (existing) return existing;
  return service.createGauge({ name, description });
}

export function recordSessionAbort(reason: string): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.abortTotal,
    '会话流中止总数（按来源）',
    { reason }
  ).inc();
}

export function observeSessionMutexWaitMs(durationMs: number): void {
  getOrCreateHistogram(
    SESSION_STABILITY_METRIC_NAMES.mutexWaitMs,
    '流式会话获取互斥锁等待耗时（ms）'
  ).observe(Math.max(0, durationMs));
}

export function observeSessionFinalizeDurationMs(durationMs: number): void {
  getOrCreateHistogram(
    SESSION_STABILITY_METRIC_NAMES.finalizeDurationMs,
    '流式会话收尾耗时（ms）'
  ).observe(Math.max(0, durationMs));
}

export function recordSessionAttachRecovered(): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.attachRecoveredTotal,
    '后台运行流被重新 attach 追平的总数'
  ).inc();
}

/**
 * 仅当**预期中止被误计入错误**时调用（正常路径禁止调用 ⇒ 该指标期望 0）。
 */
export function recordExpectedAbortErrorMisclassification(): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.expectedAbortErrorsTotal,
    '预期中止被误计入错误的次数（期望 0）'
  ).inc();
}

export function setSessionActiveSpansStale(count: number): void {
  getOrCreateGauge(
    SESSION_STABILITY_METRIC_NAMES.activeSpansStale,
    '当前存活超过阈值的 OTel active span 数（期望 0）'
  ).set(Math.max(0, count));
}

/** 采样当前 stale active span 数并写入 gauge；返回本次读数。 */
export function refreshSessionActiveSpansStaleMetric(
  now: number = Date.now()
): number {
  const stale = getOTelTracing().countStaleSpans(now);
  setSessionActiveSpansStale(stale);
  return stale;
}

/**
 * dev 门禁/诊断脚本辅助计数（当前非生产运行时埋点；dev 门禁以真实 Vite watcher
 * 冒烟测试 `client/src/tests/viteWatchIgnore.test.ts` 为准，避免把无调用方的指标
 * 冒充在线门禁）。
 */
export function recordSessionViteWatchCrash(): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.viteWatchCrash,
    'Vite dev watcher 崩溃次数（dev 门禁辅助计数）'
  ).inc();
}

/** 聚合读取当前稳定性指标快照（供运维/测试查询）。 */
export function getSessionStabilitySnapshot(): SessionStabilitySnapshot {
  const service = getMetricsService();
  const abortByReason: Record<string, number> = {};
  for (const [key, metric] of service.getAllMetrics()) {
    if (!key.startsWith(`${SESSION_STABILITY_METRIC_NAMES.abortTotal}{`)) {
      continue;
    }
    const match = /reason=([^,}]+)/.exec(key);
    if (match && typeof metric?.get === 'function') {
      abortByReason[match[1]] = Number(metric.get() ?? 0);
    }
  }
  const mutex = service.getMetric(SESSION_STABILITY_METRIC_NAMES.mutexWaitMs);
  const finalize = service.getMetric(
    SESSION_STABILITY_METRIC_NAMES.finalizeDurationMs
  );
  const readCounter = (name: string): number =>
    Number(service.getMetric(name)?.get?.() ?? 0);
  const readGauge = (name: string): number =>
    Number(service.getMetric(name)?.get?.() ?? 0);

  return {
    abortByReason,
    mutexWaitMs: mutex ? mutex.get() : null,
    finalizeDurationMs: finalize ? finalize.get() : null,
    attachRecoveredTotal: readCounter(
      SESSION_STABILITY_METRIC_NAMES.attachRecoveredTotal
    ),
    expectedAbortErrorsTotal: readCounter(
      SESSION_STABILITY_METRIC_NAMES.expectedAbortErrorsTotal
    ),
    activeSpansStale: readGauge(
      SESSION_STABILITY_METRIC_NAMES.activeSpansStale
    ),
    viteWatchCrash: readCounter(SESSION_STABILITY_METRIC_NAMES.viteWatchCrash),
  };
}
