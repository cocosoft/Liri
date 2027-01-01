/**
 * Issue #2816：内存告警阈值单一事实源，与 RuntimeHealthProbe 1500MB 对齐。
 */
import { describe, expect, it } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';
import { RUNTIME_MEMORY_WARN_THRESHOLDS_MB } from '@openliri/infra/runtimeHost/defaults';

describe('内存告警阈值（#2816）', () => {
  it('MonitoringService 默认阈值与探针首档 1500MB 一致', () => {
    expect(RUNTIME_MEMORY_WARN_THRESHOLDS_MB[0]).toBe(1500);
    const svc = new MonitoringService() as unknown as {
      config: { alertThresholds: { memoryUsage: number } };
    };
    expect(svc.config.alertThresholds.memoryUsage).toBe(1500 * 1024 * 1024);
  });
});
