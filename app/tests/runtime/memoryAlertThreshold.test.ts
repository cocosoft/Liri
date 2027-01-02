/**
 * Issue #2816：内存告警阈值单一事实源，与 RuntimeHealthProbe 1500MB 对齐。
 */
import { describe, expect, it } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';
import { RUNTIME_MEMORY_WARN_THRESHOLDS_MB } from '@openliri/infra/runtimeHost/defaults';
import { MEMORY_RSS_WARNING_MB } from '@openliri/infra/common';

describe('内存告警阈值（#2816）', () => {
  it('MonitoringService 默认阈值与探针首档 1500MB 一致', () => {
    // OBS-1：探针首档派生自 common/memoryPressure；改阈值只需改单一事实源
    expect(RUNTIME_MEMORY_WARN_THRESHOLDS_MB[0]).toBe(MEMORY_RSS_WARNING_MB);
    expect(MEMORY_RSS_WARNING_MB).toBe(1500);
    const svc = new MonitoringService() as unknown as {
      config: { alertThresholds: { memoryUsage: number } };
    };
    expect(svc.config.alertThresholds.memoryUsage).toBe(1500 * 1024 * 1024);
  });
});
