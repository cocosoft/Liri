/**
 * #1848：冷启动 CPU 峰值不应在启动宽限期内触发 CPU 告警。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';

const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

function probeService(): {
  service: MonitoringService;
  check: (cpu: NodeJS.CpuUsage) => void;
  setStartTime: (ms: number) => void;
} {
  process.env.NODE_ENV = 'development';
  const service = new MonitoringService({
    enabled: false,
    alertThresholds: {
      memoryUsage: 1024 * 1024 * 1024 * 1024,
      cpuUsage: 80,
      responseTime: 1000,
      errorRate: 5,
    },
  });
  return {
    service,
    check: (cpu) => {
      (
        service as unknown as {
          checkThresholds: (
            memory: NodeJS.MemoryUsage,
            cpu: NodeJS.CpuUsage
          ) => void;
        }
      ).checkThresholds(
        {
          rss: 1024,
          heapTotal: 0,
          heapUsed: 0,
          external: 0,
          arrayBuffers: 0,
        },
        cpu
      );
    },
    setStartTime: (ms) => {
      (service as unknown as { startTime: number }).startTime = ms;
    },
  };
}

describe('#1848 MonitoringService CPU 启动宽限期', () => {
  it('刚启动时的高 CPU 采样不触发 CPU 告警', () => {
    const { service, check } = probeService();
    check({ user: 1_000_000_000, system: 0 });
    expect(
      service.getAlerts().filter((a) => a.includes('CPU使用超过阈值'))
    ).toHaveLength(0);
  });

  it('超过启动宽限期后高 CPU 采样恢复告警', () => {
    const { service, check, setStartTime } = probeService();
    setStartTime(Date.now() - 120_000);
    check({ user: 1_000_000_000, system: 0 });
    expect(
      service.getAlerts().filter((a) => a.includes('CPU使用超过阈值'))
    ).toHaveLength(1);
  });
});
