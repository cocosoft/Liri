/**
 * TeammateBackend spawn/restart 启动生命周期回归（issue #1013）。
 */
import { describe, expect, test } from 'bun:test';
import { TeammateManager } from '@modules/subagent/TeammateManager';
import {
  BaseTeammateBackend,
  type TeammateConfig,
} from '@modules/subagent/backends/TeammateBackend';
import type { SubAgent } from '@modules/subagent/types/SubAgent';

class StartTrackingBackend extends BaseTeammateBackend {
  readonly type = 'in_process' as const;
  startCalls = 0;

  protected async createAgent(_config: TeammateConfig): Promise<SubAgent> {
    return {
      start: async () => {
        this.startCalls++;
      },
      stop: async () => undefined,
    } as unknown as SubAgent;
  }
}

describe('TeammateBackend agent.start 生命周期（issue #1013）', () => {
  test('spawn 与 restart 都调用底层 agent.start()', async () => {
    const backend = new StartTrackingBackend();
    const manager = new TeammateManager();
    manager.registerBackend('in_process', backend);

    const handle = await manager.spawnTeammate('in_process', {
      name: 'worker-start',
    });
    expect(backend.startCalls).toBe(1);

    await manager.restartTeammate(handle.id);
    expect(backend.startCalls).toBe(2);
  });
});
