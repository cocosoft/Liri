/**
 * GitHub #887：TeamMemorySyncService.sync 进程内单飞契约（并发第二次立即 in-progress）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamMemorySyncService } from '@openliri/infra/memory/services/TeamMemorySyncService';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('TeamMemorySyncService.sync 单飞契约（#887）', () => {
  it('并发第二次立即 already in progress；结束后恢复可同步', async () => {
    const localDir = mkdtempSync(join(tmpdir(), 'team-sync-contract-'));
    dirs.push(localDir);
    const service = new TeamMemorySyncService({
      serverUrl: '',
      teamId: 'team-contract',
      localDir,
    });

    const [r1, r2] = await Promise.all([service.sync(), service.sync()]);
    expect(r1.errors.join(' ')).toContain('NOT_CONFIGURED');
    expect(r2.success).toBe(false);
    expect(r2.errors.join(' ')).toContain('already in progress');

    const after = await service.sync();
    expect(after.errors.join(' ')).toContain('NOT_CONFIGURED');
  });
});
