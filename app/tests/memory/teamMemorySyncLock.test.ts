/**
 * GitHub #621：团队同步路径纳入跨进程写锁（持锁期间等待，释放后完成）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamMemoryService } from '@openliri/infra/memory/services/TeamMemoryService';
import { TeamMemorySyncService } from '@openliri/infra/memory/services/TeamMemorySyncService';
import { acquireMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';

const dirs: string[] = [];
const services: TeamMemoryService[] = [];

afterEach(() => {
  while (services.length > 0) {
    (
      services.pop()! as unknown as { stopAutoSync(): void }
    ).stopAutoSync();
  }
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('团队同步写锁覆盖（#621）', () => {
  it('TeamMemoryService.sync 持锁期间等待，释放后完成', async () => {
    const teamDir = mkdtempSync(join(tmpdir(), 'team-sync-lock-legacy-'));
    dirs.push(teamDir);
    const service = new TeamMemoryService({} as never, {
      enabled: false,
      teamId: 'team-1',
      teamMemoryDir: teamDir,
    });
    services.push(service);

    const lock = await acquireMemoryWriteLock(teamDir);
    let done = false;
    const pending = service.sync().then((record) => {
      done = true;
      return record;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(done).toBe(false);
    await lock.release();
    await pending;
    expect(done).toBe(true);
    expect(existsSync(join(teamDir, '.memory-write.lock'))).toBe(false);
  });

  it('TeamMemorySyncService.sync 持锁期间等待，释放后完成', async () => {
    const localDir = mkdtempSync(join(tmpdir(), 'team-sync-lock-v2-'));
    dirs.push(localDir);
    const service = new TeamMemorySyncService({
      serverUrl: '',
      teamId: 'team-1',
      localDir,
    });

    const lock = await acquireMemoryWriteLock(localDir);
    let done = false;
    const pending = service.sync().then((result) => {
      done = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(done).toBe(false);
    await lock.release();
    await pending;
    expect(done).toBe(true);
    expect(existsSync(join(localDir, '.memory-write.lock'))).toBe(false);
  });
});
