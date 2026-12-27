/**
 * GitHub #619：TeamMemoryService.sync 单飞（并发调用复用同一 promise）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TeamMemoryService } from '@openliri/infra/memory/services/TeamMemoryService';

const dirs: string[] = [];
const services: TeamMemoryService[] = [];

afterEach(() => {
  while (services.length > 0) {
    const service = services.pop()!;
    (
      service as unknown as { stopAutoSync(): void }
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

describe('TeamMemoryService.sync 单飞（#619）', () => {
  it('进行中并发 sync 只执行一轮并返回同一记录；完成后可再次同步', async () => {
    const teamDir = mkdtempSync(join(tmpdir(), 'team-sync-singleflight-'));
    dirs.push(teamDir);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let getAllCalls = 0;
    const manager = {
      getAllMemories: async () => {
        getAllCalls += 1;
        if (getAllCalls === 1) await gate;
        return [];
      },
      updateMemory: async () => {
        throw new Error('unexpected');
      },
      createMemory: async () => {
        throw new Error('unexpected');
      },
      deleteMemory: async () => {},
      getMemory: async () => null,
    };
    const service = new TeamMemoryService(manager as never, {
      enabled: true,
      teamId: 'team-1',
      teamMemoryDir: teamDir,
      syncInterval: 1_000_000,
    });
    services.push(service);

    const p1 = service.sync();
    const p2 = service.sync();
    // 写锁获取为异步 fs 操作，轮询等待首轮真正进入 getAllMemories
    for (let i = 0; i < 100 && getAllCalls === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(getAllCalls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getAllCalls).toBe(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(r1.status).not.toBe('error');
    expect(getAllCalls).toBe(2); // 首轮 getLocalTeamMemories + updateLocalTeamMemories

    await service.sync();
    expect(getAllCalls).toBe(4); // 新一轮再次两处读取
  });
});
