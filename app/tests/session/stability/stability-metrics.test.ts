/**
 * Task 7：会话稳定性指标门禁（复用 MetricsService，不新建指标体系）。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { getMetricsService } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { getErrorStats } from '@openliri/infra/error/handleError';
import { sendApiError } from '../../../src/infrastructure/http/handlers/handler-utils.js';
import { createSystemAbortReason } from '@modules/query';
import {
  SESSION_STABILITY_METRIC_NAMES,
  getSessionStabilitySnapshot,
  observeSessionFinalizeDurationMs,
  observeSessionMutexWaitMs,
  recordExpectedAbortErrorMisclassification,
  recordSessionAbort,
  recordSessionAttachRecovered,
  recordSessionViteWatchCrash,
  refreshSessionActiveSpansStaleMetric,
  setSessionActiveSpansStale,
} from '@openliri/infra/monitoring';

const svc = getMetricsService();

beforeEach(() => {
  svc.clearMetrics();
});

describe('Task 7 会话稳定性指标', () => {
  it('中止/互斥等待/收尾/attach 恢复指标按唯一事实源记录并可查询', () => {
    recordSessionAbort('system');
    recordSessionAbort('system');
    recordSessionAbort('user');
    observeSessionMutexWaitMs(12);
    observeSessionMutexWaitMs(30);
    observeSessionFinalizeDurationMs(8);
    recordSessionAttachRecovered();
    recordSessionAttachRecovered();

    expect(
      svc
        .getMetric(SESSION_STABILITY_METRIC_NAMES.abortTotal, {
          reason: 'system',
        })
        ?.get()
    ).toBe(2);
    expect(
      svc
        .getMetric(SESSION_STABILITY_METRIC_NAMES.abortTotal, {
          reason: 'user',
        })
        ?.get()
    ).toBe(1);
    const mutex = svc
      .getMetric(SESSION_STABILITY_METRIC_NAMES.mutexWaitMs)
      ?.get();
    expect(mutex.count).toBe(2);
    expect(mutex.sum).toBe(42);
    // 毫秒指标使用毫秒级桶（12ms/30ms 均落入 50ms 桶），不能落入秒级默认桶
    expect(mutex.buckets['50']).toBe(2);
    expect(mutex.buckets['500']).toBe(2);
    expect(mutex.buckets['0.5']).toBeUndefined();
    const finalize = svc
      .getMetric(SESSION_STABILITY_METRIC_NAMES.finalizeDurationMs)
      ?.get();
    expect(finalize.count).toBe(1);
    expect(finalize.sum).toBe(8);
    expect(
      svc.getMetric(SESSION_STABILITY_METRIC_NAMES.attachRecoveredTotal)?.get()
    ).toBe(2);

    const snapshot = getSessionStabilitySnapshot();
    expect(snapshot.abortByReason).toEqual({ system: 2, user: 1 });
    expect(snapshot.mutexWaitMs?.sum).toBe(42);
    expect(snapshot.finalizeDurationMs?.sum).toBe(8);
    expect(snapshot.attachRecoveredTotal).toBe(2);
  });

  it('预期中止不增加 error 统计，expected_abort_errors_total 保持 0', async () => {
    const before = getErrorStats().total;
    await handleError(createSystemAbortReason(), {
      module: 'stability-test',
      action: 'expected_abort',
    });
    expect(getErrorStats().total).toBe(before);
    expect(
      svc
        .getMetric(SESSION_STABILITY_METRIC_NAMES.expectedAbortErrorsTotal)
        ?.get() ?? 0
    ).toBe(0);
    expect(getSessionStabilitySnapshot().expectedAbortErrorsTotal).toBe(0);
  });

  it('误把预期中止计入错误时才增加 expected_abort_errors_total（门禁期望 0）', () => {
    recordExpectedAbortErrorMisclassification();
    expect(
      svc
        .getMetric(SESSION_STABILITY_METRIC_NAMES.expectedAbortErrorsTotal)
        ?.get()
    ).toBe(1);
  });

  it('真实错误响应边界（sendApiError）若把预期中止当错误暴露 ⇒ 命中误分类门禁', () => {
    const res = {
      writeHead: () => {},
      end: () => {},
    } as never;
    const before = getSessionStabilitySnapshot().expectedAbortErrorsTotal;
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'internal error',
      cause: createSystemAbortReason(),
    });
    expect(getSessionStabilitySnapshot().expectedAbortErrorsTotal).toBe(
      before + 1
    );
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'internal error',
      cause: new Error('boom'),
    });
    expect(getSessionStabilitySnapshot().expectedAbortErrorsTotal).toBe(
      before + 1
    );
  });

  it('activeSpans stale 指标可刷新，session_vite_watch_crash 作为 dev 门禁辅助计数可读', () => {
    setSessionActiveSpansStale(3);
    expect(
      svc.getMetric(SESSION_STABILITY_METRIC_NAMES.activeSpansStale)?.get()
    ).toBe(3);
    const stale = refreshSessionActiveSpansStaleMetric();
    expect(stale).toBeGreaterThanOrEqual(0);
    expect(getSessionStabilitySnapshot().activeSpansStale).toBe(stale);

    expect(getSessionStabilitySnapshot().viteWatchCrash).toBe(0);
    recordSessionViteWatchCrash();
    expect(getSessionStabilitySnapshot().viteWatchCrash).toBe(1);
  });
});
