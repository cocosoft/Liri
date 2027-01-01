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
  toolFailureTotal: 'session_tool_failure_total',
  sandboxIntegrityDeniedTotal: 'session_sandbox_integrity_denied_total',
  circuitBreakerTotal: 'session_circuit_breaker_total',
  syntheticInterruptTotal: 'session_synthetic_interrupt_total',
} as const;

/** 进程启动时刻（进程内指标在重启后归零，快照显式给出起点避免误读为历史全量）。 */
const RUNTIME_STARTED_AT = new Date().toISOString();

export interface SessionStabilitySnapshot {
  abortByReason: Record<string, number>;
  mutexWaitMs: {
    count: number;
    sum: number;
    buckets: Record<string, number>;
  } | null;
  finalizeDurationMs: {
    count: number;
    sum: number;
    buckets: Record<string, number>;
  } | null;
  attachRecoveredTotal: number;
  expectedAbortErrorsTotal: number;
  activeSpansStale: number;
  viteWatchCrash: number;
  toolFailuresByKind: Record<string, number>;
  sandboxIntegrityDeniedTotal: number;
  circuitBreakersByReason: Record<string, number>;
  syntheticInterruptsByReason: Record<string, number>;
  runtimeStartedAt: string;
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

export function recordToolFailure(tool: string, failureKind: string): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.toolFailureTotal,
    '工具失败总数（按工具与结构化失败分类）',
    { tool, failureKind }
  ).inc();
}

export function recordSandboxIntegrityDenied(tool: string): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.sandboxIntegrityDeniedTotal,
    'Windows 沙箱完整性标签拒绝总数（按工具）',
    { tool }
  ).inc();
}

export function recordCircuitBreaker(reason: string): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.circuitBreakerTotal,
    'Agent loop 熔断总数（按原因）',
    { reason }
  ).inc();
}

export function recordSyntheticInterrupt(reason: string): void {
  getOrCreateCounter(
    SESSION_STABILITY_METRIC_NAMES.syntheticInterruptTotal,
    '崩溃恢复合成中断总数（按终止原因）',
    { reason }
  ).inc();
}

function parseCounterLabels(
  key: string,
  metricName: string
): Record<string, string> | null {
  if (!key.startsWith(`${metricName}{`) || !key.endsWith('}')) return null;
  const body = key.slice(metricName.length + 1, -1);
  const labels: Record<string, string> = {};
  for (const part of body.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) labels[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return labels;
}

function collectLabeledCounters(
  metricName: string,
  keyOf: (labels: Record<string, string>) => string | null
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, metric] of getMetricsService().getAllMetrics()) {
    const labels = parseCounterLabels(key, metricName);
    if (!labels || typeof metric?.get !== 'function') continue;
    const bucket = keyOf(labels);
    if (!bucket) continue;
    out[bucket] = (out[bucket] ?? 0) + Number(metric.get() ?? 0);
  }
  return out;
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
  const toolFailuresByKind = collectLabeledCounters(
    SESSION_STABILITY_METRIC_NAMES.toolFailureTotal,
    (labels) =>
      labels['tool'] && labels['failureKind']
        ? `${labels['tool']}:${labels['failureKind']}`
        : null
  );
  const sandboxIntegrityByTool = collectLabeledCounters(
    SESSION_STABILITY_METRIC_NAMES.sandboxIntegrityDeniedTotal,
    (labels) => labels['tool'] ?? 'unknown'
  );
  const sandboxIntegrityDeniedTotal = Object.values(
    sandboxIntegrityByTool
  ).reduce((sum, value) => sum + value, 0);
  const circuitBreakersByReason = collectLabeledCounters(
    SESSION_STABILITY_METRIC_NAMES.circuitBreakerTotal,
    (labels) => labels['reason'] ?? 'unknown'
  );
  const syntheticInterruptsByReason = collectLabeledCounters(
    SESSION_STABILITY_METRIC_NAMES.syntheticInterruptTotal,
    (labels) => labels['reason'] ?? 'unknown'
  );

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
    toolFailuresByKind,
    sandboxIntegrityDeniedTotal,
    circuitBreakersByReason,
    syntheticInterruptsByReason,
    runtimeStartedAt: RUNTIME_STARTED_AT,
  };
}
