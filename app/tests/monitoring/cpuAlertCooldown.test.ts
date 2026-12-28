import { describe, expect, it, spyOn } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';

describe('Phase 35：CPU 告警冷却去重', () => {
  it('60s 冷却窗口内连续超阈值只记录一次告警', () => {
    const service = new MonitoringService({
      alertThresholds: {
        memoryUsage: 1024 * 1024 * 1024,
        cpuUsage: 80,
        responseTime: 1000,
        errorRate: 5,
      },
    });
    const internals = service as unknown as {
      startTime: number;
      checkThresholds: (
        memory: NodeJS.MemoryUsage,
        cpu: NodeJS.CpuUsage
      ) => void;
      addAlert: (message: string) => void;
    };
    // #1848：启动后有 60s CPU 宽限期，冷却测试需越过宽限期
    internals.startTime = Date.now() - 120_000;
    const alertSpy = spyOn(internals, 'addAlert').mockImplementation(() => {});
    try {
      const highCpu = { user: 2_000_000_000, system: 0 };
      const memory = { rss: 0 } as NodeJS.MemoryUsage;
      internals.checkThresholds(memory, highCpu);
      internals.checkThresholds(memory, highCpu);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(String(alertSpy.mock.calls[0]?.[0])).toContain('CPU使用超过阈值');
    } finally {
      alertSpy.mockRestore();
    }
  });
});
