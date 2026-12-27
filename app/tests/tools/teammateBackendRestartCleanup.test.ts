/**
 * TeammateBackend.restart 失败清理回归（issue #889）。
 */
import { describe, expect, test } from 'bun:test';
import { TeammateManager } from '@modules/subagent/TeammateManager';
import {
  BaseTeammateBackend,
  type TeammateConfig,
} from '@modules/subagent/backends/TeammateBackend';
import type { SubAgent } from '@modules/subagent/types/SubAgent';

class FlakyBackend extends BaseTeammateBackend {
  readonly type = 'in_process' as const;
  private failCreate = false;

  setFailCreate(value: boolean): void {
    this.failCreate = value;
  }

  handleCount(): number {
    return this.handles.size;
  }

  protected async createAgent(_config: TeammateConfig): Promise<SubAgent> {
    if (this.failCreate) {
      throw new Error('createAgent failed');
    }
    return {
      stop: async () => undefined,
    } as unknown as SubAgent;
  }
}

describe('TeammateBackend restart 失败清理（issue #889）', () => {
  test('restart 失败后 manager 与 backend 均无残留 teammate/handle', async () => {
    const backend = new FlakyBackend();
    const manager = new TeammateManager();
    manager.registerBackend('in_process', backend);
    const handle = await manager.spawnTeammate('in_process', {
      name: 'worker-a',
    });
    expect(manager.getTeammateCount()).toBe(1);
    expect(backend.handleCount()).toBe(1);

    backend.setFailCreate(true);
    await expect(manager.restartTeammate(handle.id)).rejects.toThrow(
      'createAgent failed'
    );
    expect(manager.getTeammateCount()).toBe(0);
    expect(backend.handleCount()).toBe(0);
  });
});
