/**
 * Issue #2806：健康检查日志的 memory 必须与告警/运行时探针同用 RSS，
 * 并单独标注 heapUsed，避免同进程出现 656MB vs 1635MB 两套口径。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring/MonitoringService';
import { getLogger } from '@openliri/infra/monitoring';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length > 0) restores.pop()!();
});

describe('MonitoringService 健康检查内存口径（#2806）', () => {
  it('meta.memory 使用 RSS，heapUsed 单独提供', () => {
    const service = new MonitoringService();
    const rssSpy = spyOn(service, 'getSystemStatus').mockReturnValue({
      uptime: 10,
      memory: {
        rss: 150 * 1024 * 1024,
        heapUsed: 60 * 1024 * 1024,
        heapTotal: 90 * 1024 * 1024,
        external: 1,
        arrayBuffers: 1,
      },
      cpu: { user: 0, system: 0 },
      disk: { total: 0, free: 0, used: 0, usage: 0 },
      network: { interfaces: [] },
      loadAverage: [],
      process: { pid: 1, title: 'test', version: '', env: 'test' },
    } as never);
    const logger = getLogger('monitoring:service');
    const infoSpy = spyOn(logger, 'info').mockImplementation(() => {});
    restores.push(
      () => rssSpy.mockRestore(),
      () => infoSpy.mockRestore()
    );
    const internals = service as unknown as { performHealthCheck(): void };
    internals.performHealthCheck();
    const call = infoSpy.mock.calls.find((args) =>
      String(args[0]).includes('健康检查: 系统状态正常')
    );
    expect(call).toBeDefined();
    const meta = call?.[1] as Record<string, unknown>;
    expect(meta.memory).toBe('150.00 MB');
    expect(meta.heapUsed).toBe('60.00 MB');
  });
});
