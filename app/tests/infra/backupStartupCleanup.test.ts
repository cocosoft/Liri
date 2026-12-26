import { describe, expect, it } from 'bun:test';
import { MonitoringService } from '@openliri/infra/monitoring';

describe('Phase 19 启动备份清理：无新备份也执行保留策略', () => {
  it('backupIfNeeded 返回空时仍调用 cleanup', () => {
    const service = Object.create(
      MonitoringService.prototype,
    ) as unknown as {
      backupManager: {
        backupIfNeeded: () => [];
        cleanup: () => Array<{
          name: string;
          deletedCount: number;
          remainingCount: number;
          freedBytes: number;
        }>;
      };
      log: (level: string, message: string) => void;
      performStartupBackup: () => void;
    };
    let cleanupCalls = 0;
    service.backupManager = {
      backupIfNeeded: () => [],
      cleanup: () => {
        cleanupCalls += 1;
        return [
          {
            name: 'app',
            deletedCount: 4,
            remainingCount: 3,
            freedBytes: 4 * 398 * 1024 * 1024,
          },
        ];
      },
    };
    service.log = () => {};
    service.performStartupBackup();
    expect(cleanupCalls).toBe(1);
  });
});
