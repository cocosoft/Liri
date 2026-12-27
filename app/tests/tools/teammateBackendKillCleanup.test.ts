/**
 * TeammateBackend.kill 失败清理回归（issue #896）。
 */
import { describe, expect, test } from 'bun:test';
import { TeammateManager } from '@modules/subagent/TeammateManager';
import {
  BaseTeammateBackend,
  type TeammateConfig,
} from '@modules/subagent/backends/TeammateBackend';
import type { SubAgent } from '@modules/subagent/types/SubAgent';

class StopFailBackend extends BaseTeammateBackend {
  readonly type = 'in_process' as const;

  handleCount(): number {
    return this.handles.size;
  }

  protected async createAgent(_config: TeammateConfig): Promise<SubAgent> {
    return {
      stop: async () => {
        throw new Error('stop failed');
      },
    } as unknown as SubAgent;
  }
}

describe('TeammateBackend kill 失败清理（issue #896）', () => {
  test('kill 时 agent.stop 抛错后 manager 与 backend 均无残留', async () => {
    const backend = new StopFailBackend();
    const manager = new TeammateManager();
    manager.registerBackend('in_process', backend);
    const handle = await manager.spawnTeammate('in_process', {
      name: 'worker-kill',
    });
    expect(manager.getTeammateCount()).toBe(1);
    expect(backend.handleCount()).toBe(1);

    await expect(manager.killTeammate(handle.id)).rejects.toThrow(
      'stop failed'
    );
    expect(manager.getTeammateCount()).toBe(0);
    expect(backend.handleCount()).toBe(0);
  });
});
