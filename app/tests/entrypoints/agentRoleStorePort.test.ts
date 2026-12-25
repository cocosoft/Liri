/**
 * 组合根 AgentRoleStore 端口接线回归：
 * 必须在 AgentTool 构造前可解析，否则“刷新可用子代理类型名”启动即失败并保留旧快照。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  getAgentRoleStorePort,
  registerAgentRoleStoreProvider,
} from '@openliri/tool-agent/AgentTool/agentRolePort';
import { registerAgentRoleStorePort } from '../../src/entrypoints/agentRoleStorePort';

afterEach(async () => {
  // 还原 preload 注册的生产映射，避免顺序污染后续 AgentTool 测试
  await registerAgentRoleStorePort();
});

describe('registerAgentRoleStorePort', () => {
  it('注册后端口可解析出 AgentRoleStore 能力', async () => {
    registerAgentRoleStoreProvider(undefined);
    await registerAgentRoleStorePort();
    const store = getAgentRoleStorePort();
    expect(typeof store.init).toBe('function');
    expect(typeof store.listEnabled).toBe('function');
    expect(typeof store.resolveForDelegation).toBe('function');
  });
});
