/**
 * #2945 OBS-1：MonitoringService 默认值与 AlertManager 默认告警规则共用
 * runtimeHost/defaults.ts 的阈值常量，避免同一健康口径多处维护。
 */
import { describe, expect, it } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';
import { AlertManager } from '@openliri/infra/monitoring/alerts/AlertManager';
import {
  RUNTIME_CPU_STARTUP_GRACE_MS,
  RUNTIME_CPU_WARN_PERCENT,
  RUNTIME_ERROR_RATE_WARN_PERCENT,
  RUNTIME_HEAP_USED_WARN_BYTES,
  RUNTIME_HEALTH_CHECK_INTERVAL_MS,
  RUNTIME_METRICS_INTERVAL_MS,
  RUNTIME_RESPONSE_TIME_WARN_MS,
} from '@openliri/infra/runtimeHost/defaults';

interface MonitoringInternals {
  config: {
    metricsInterval: number;
    healthCheckInterval: number;
    alertThresholds: {
      memoryUsage: number;
      cpuUsage: number;
      responseTime: number;
      errorRate: number;
    };
  };
}

describe('观测阈值单一事实源（#2945 OBS-1）', () => {
  it('MonitoringService 默认间隔与告警阈值引用 defaults 常量', () => {
    const service = new MonitoringService({
      enabled: false,
    }) as unknown as MonitoringInternals;

    expect(RUNTIME_CPU_STARTUP_GRACE_MS).toBe(60_000);
    expect(service.config.metricsInterval).toBe(RUNTIME_METRICS_INTERVAL_MS);
    expect(service.config.healthCheckInterval).toBe(
      RUNTIME_HEALTH_CHECK_INTERVAL_MS
    );
    expect(service.config.alertThresholds.cpuUsage).toBe(
      RUNTIME_CPU_WARN_PERCENT
    );
    expect(service.config.alertThresholds.responseTime).toBe(
      RUNTIME_RESPONSE_TIME_WARN_MS
    );
    expect(service.config.alertThresholds.errorRate).toBe(
      RUNTIME_ERROR_RATE_WARN_PERCENT
    );
  });

  it('AlertManager 默认规则在同一阈值边界触发', () => {
    const manager = new AlertManager({ enabled: true });
    const rule = (id: string) => {
      const found = manager.getRule(id);
      if (!found) throw new Error(`missing default rule: ${id}`);
      return found;
    };
    const triggered = (id: string, metrics: Record<string, number[]>) =>
      rule(id).condition(metrics);

    expect(
      triggered('memory-high', {
        'memory.heapUsed': [RUNTIME_HEAP_USED_WARN_BYTES],
      })
    ).toBe(false);
    expect(
      triggered('memory-high', {
        'memory.heapUsed': [RUNTIME_HEAP_USED_WARN_BYTES + 1],
      })
    ).toBe(true);

    expect(
      triggered('cpu-high', { 'cpu.user': [RUNTIME_CPU_WARN_PERCENT] })
    ).toBe(false);
    expect(
      triggered('cpu-high', { 'cpu.user': [RUNTIME_CPU_WARN_PERCENT + 1] })
    ).toBe(true);

    expect(
      triggered('response-time-high', {
        'response.time': [RUNTIME_RESPONSE_TIME_WARN_MS],
      })
    ).toBe(false);
    expect(
      triggered('response-time-high', {
        'response.time': [RUNTIME_RESPONSE_TIME_WARN_MS + 1],
      })
    ).toBe(true);

    expect(
      triggered('error-rate-high', {
        'error.rate': [RUNTIME_ERROR_RATE_WARN_PERCENT],
      })
    ).toBe(false);
    expect(
      triggered('error-rate-high', {
        'error.rate': [RUNTIME_ERROR_RATE_WARN_PERCENT + 0.1],
      })
    ).toBe(true);
  });
});
