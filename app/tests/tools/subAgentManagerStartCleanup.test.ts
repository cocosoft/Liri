/**
 * SubAgentManager createSubAgent 启动失败清理回归（issue #1173）。
 */
import { describe, expect, test } from 'bun:test';
import { SubAgentManager } from '@modules/subagent/SubAgentManager';
import { SubAgentFactory } from '@modules/subagent/SubAgentFactory';
import {
  SubAgentStatus,
  SubAgentType,
  type SubAgent,
  type SubAgentConfig,
} from '@modules/subagent/types/SubAgent';

class StartFailingFactory extends SubAgentFactory {
  stopped = false;
  readonly agent = {
    id: 'failing',
    name: 'failing',
    type: SubAgentType.CUSTOM,
    status: SubAgentStatus.CREATED,
    config: {},
    start: async () => {
      throw new Error('start boom');
    },
    stop: async () => {
      this.stopped = true;
      this.agent.status = SubAgentStatus.TERMINATED;
    },
  } as unknown as SubAgent;

  override createSubAgent(_config: SubAgentConfig): SubAgent {
    return this.agent;
  }
}

describe('SubAgentManager 启动失败清理（issue #1173）', () => {
  test('start 抛错时调用 stop 回收，且失败实例不入表', async () => {
    const manager = new SubAgentManager(new SubAgentFactory());
    const factory = new StartFailingFactory();
    manager.registerSubAgentType(SubAgentType.CUSTOM, factory);

    await expect(
      manager.createSubAgent({
        id: 'fail-1',
        name: 'fail-1',
        type: SubAgentType.CUSTOM,
      })
    ).rejects.toThrow('start boom');

    expect(factory.stopped).toBe(true);
    expect(manager.hasSubAgent('fail-1')).toBe(false);
    expect(manager.size()).toBe(0);
  });
});
