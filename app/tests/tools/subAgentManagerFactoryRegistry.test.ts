/**
 * SubAgentManager 类型工厂注册接线回归（issue #1155）。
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

class MarkerFactory extends SubAgentFactory {
  calls = 0;
  readonly agent = {
    id: 'marker',
    name: 'marker',
    type: SubAgentType.CUSTOM,
    status: SubAgentStatus.CREATED,
    config: {},
    start: async () => {
      this.agent.status = SubAgentStatus.RUNNING;
    },
    stop: async () => {
      this.agent.status = SubAgentStatus.TERMINATED;
    },
  } as unknown as SubAgent;

  override createSubAgent(_config: SubAgentConfig): SubAgent {
    this.calls++;
    return this.agent;
  }
}

describe('SubAgentManager 注册工厂（issue #1155）', () => {
  test('registerSubAgentType 后 createSubAgent 使用注册工厂；注销后回退默认工厂', async () => {
    const manager = new SubAgentManager(new SubAgentFactory());
    const marker = new MarkerFactory();
    manager.registerSubAgentType(SubAgentType.CUSTOM, marker);

    const agent = await manager.createSubAgent({
      id: 'custom-1',
      name: 'custom-1',
      type: SubAgentType.CUSTOM,
    });
    expect(agent).toBe(marker.agent);
    expect(marker.calls).toBe(1);
    expect(marker.agent.status).toBe(SubAgentStatus.RUNNING);

    manager.unregisterSubAgentType(SubAgentType.CUSTOM);
    const fallback = await manager.createSubAgent({
      id: 'custom-2',
      name: 'custom-2',
      type: SubAgentType.CUSTOM,
    });
    expect(fallback).not.toBe(marker.agent);
    expect(marker.calls).toBe(1);
    await manager.cleanup();
  });
});
