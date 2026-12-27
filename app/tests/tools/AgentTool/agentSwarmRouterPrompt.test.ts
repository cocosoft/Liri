/**
 * Swarm per-task 内置 router 系统提示词选择回归（issue #860）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';

describe('Swarm 内置 router 系统提示词（issue #860）', () => {
  test('resolveSwarmTaskDescriptors(router) 使用 router 分诊提示词而非通用默认', async () => {
    const tool = new AgentTool();
    const resolve = Reflect.get(tool, 'resolveSwarmTaskDescriptors') as (
      tasks: Array<{ id: string; agentType?: string }>
    ) => Promise<Map<string, { systemPrompt?: string }>>;
    const resolved = await resolve.call(tool, [
      { id: 't1', agentType: 'router' },
    ]);
    expect(resolved.get('t1')?.systemPrompt).toContain('分诊器');
  });
});
