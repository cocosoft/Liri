/**
 * TeammateManager 广播统计一致性回归（issue #1140）。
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

class RecordingBackend implements TeammateBackend {
  readonly type = 'in_process' as const;
  private seq = 0;
  sent: Array<{ id: string; message: unknown }> = [];

  async spawn(config: TeammateConfig): Promise<TeammateHandle> {
    this.seq++;
    return {
      id: `rec-${this.seq}-${config.name}`,
      name: config.name,
      backend: this,
      agent: {} as unknown as SubAgent,
      config,
      status: 'running',
      createdAt: Date.now(),
    };
  }

  async kill(): Promise<void> {}
  async sendMessage(handle: TeammateHandle, message: unknown): Promise<void> {
    this.sent.push({ id: handle.id, message });
  }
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

const msg = {
  id: 'm1',
  role: 'user',
  type: 'message',
  content: 'hello',
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('TeammateManager 广播统计（issue #1140）', () => {
  test('broadcastMessage 成功后更新 messageCount / history', async () => {
    const backend = new RecordingBackend();
    const manager = new TeammateManager();
    manager.registerBackend('in_process', backend);
    const a = await manager.spawnTeammate('in_process', { name: 'a' });
    const b = await manager.spawnTeammate('in_process', { name: 'b' });

    await manager.broadcastMessage(msg as never);

    expect(backend.sent).toHaveLength(2);
    for (const handle of [a, b]) {
      const member = manager
        .getTeamMembers()
        .find((m) => m.handle.id === handle.id);
      expect(member?.messageCount).toBe(1);
      expect(manager.getMessageHistory(handle.id)).toHaveLength(1);
    }
  });

  test('broadcastMessageExcluding 仅对接收者记账', async () => {
    const backend = new RecordingBackend();
    const manager = new TeammateManager();
    manager.registerBackend('in_process', backend);
    const a = await manager.spawnTeammate('in_process', { name: 'a' });
    const b = await manager.spawnTeammate('in_process', { name: 'b' });

    await manager.broadcastMessage(msg as never);
    await manager.broadcastMessageExcluding(msg as never, a.id);

    const memberA = manager.getTeamMembers().find((m) => m.handle.id === a.id);
    const memberB = manager.getTeamMembers().find((m) => m.handle.id === b.id);
    expect(memberA?.messageCount).toBe(1);
    expect(memberB?.messageCount).toBe(2);
    expect(manager.getMessageHistory(a.id)).toHaveLength(1);
    expect(manager.getMessageHistory(b.id)).toHaveLength(2);
  });
});
