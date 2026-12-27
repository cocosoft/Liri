/**
 * TeammateManager 并发 spawn 竞态回归（issue #1135）。
 */
import { describe, expect, test } from 'bun:test';
import { TeammateManager } from '@modules/subagent/TeammateManager';
import type {
  TeammateBackend,
  TeammateConfig,
  TeammateHandle,
  TeammateStatus,
} from '@modules/subagent/backends/TeammateBackend';
import type { SubAgent } from '@modules/subagent/types/SubAgent';

class SlowSpawnBackend implements TeammateBackend {
  readonly type = 'in_process' as const;
  private seq = 0;

  async spawn(config: TeammateConfig): Promise<TeammateHandle> {
    await new Promise((resolve) => setTimeout(resolve, 20));
    this.seq++;
    return {
      id: `slow-${this.seq}-${config.name}`,
      name: config.name,
      backend: this,
      agent: {} as unknown as SubAgent,
      config,
      status: 'running',
      createdAt: Date.now(),
    };
  }

  async kill(): Promise<void> {}
  async sendMessage(): Promise<void> {}
  onMessage(): void {}
  offMessage(): void {}
  async getStatus(): Promise<TeammateStatus> {
    return 'running';
  }
  onStatusChange(): void {}
  async restart(): Promise<void> {}
  async isHealthy(): Promise<boolean> {
    return true;
  }
}

describe('TeammateManager 并发 spawn（issue #1135）', () => {
  test('同名并发 spawn 只成功 1 个', async () => {
    const manager = new TeammateManager();
    manager.registerBackend('in_process', new SlowSpawnBackend());

    const results = await Promise.allSettled([
      manager.spawnTeammate('in_process', { name: 'dup' }),
      manager.spawnTeammate('in_process', { name: 'dup' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(manager.getActiveTeammates()).toHaveLength(1);
  });

  test('maxTeammates=1 并发不同名 spawn 只成功 1 个', async () => {
    const manager = new TeammateManager({ maxTeammates: 1 });
    manager.registerBackend('in_process', new SlowSpawnBackend());

    const results = await Promise.allSettled([
      manager.spawnTeammate('in_process', { name: 'a' }),
      manager.spawnTeammate('in_process', { name: 'b' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(manager.getActiveTeammates()).toHaveLength(1);
  });
});
