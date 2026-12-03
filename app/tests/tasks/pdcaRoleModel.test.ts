/**
 * PDCA 角色模型覆盖（P2-2，2026-12-03）
 *
 * 规则：`agent_roles` 同名行（启用 + model 非空）覆盖 PDCA 角色模型；
 * 其余情况一律返回 null（调用方回退任务分工），**默认行为不变**。
 */
import { describe, expect, it } from 'bun:test';

import {
  resolvePdcaRoleModelOverride,
  resolveRoleModel,
  type AgentRoleLookup,
} from '@modules/tasks/lro/pdcaRoleModel';
import type { AgentRoleConfig } from '@modules/workspace/AgentRoleStore';

function role(overrides: Partial<AgentRoleConfig> = {}): AgentRoleConfig {
  return {
    agentId: 'planner',
    name: 'Planner',
    expertise: [],
    weight: 1,
    systemPrompt: '',
    enabled: true,
    icon: '🤖',
    sortOrder: 0,
    ...overrides,
  };
}

function lookupReturning(value: AgentRoleConfig | null): AgentRoleLookup {
  return { getByAgentId: async () => value };
}

describe('resolvePdcaRoleModelOverride', () => {
  it('启用且配置了 model ⇒ 返回覆盖值（去空白）', async () => {
    await expect(
      resolvePdcaRoleModelOverride(
        'planner',
        lookupReturning(role({ model: '  my-planner-model  ' }))
      )
    ).resolves.toBe('my-planner-model');
  });

  it('角色不存在 / 被禁用 / model 为空 ⇒ null（回退任务分工）', async () => {
    await expect(
      resolvePdcaRoleModelOverride('planner', lookupReturning(null))
    ).resolves.toBeNull();
    await expect(
      resolvePdcaRoleModelOverride(
        'planner',
        lookupReturning(role({ enabled: false, model: 'm' }))
      )
    ).resolves.toBeNull();
    await expect(
      resolvePdcaRoleModelOverride(
        'planner',
        lookupReturning(role({ model: '   ' }))
      )
    ).resolves.toBeNull();
    await expect(
      resolvePdcaRoleModelOverride('planner', lookupReturning(role()))
    ).resolves.toBeNull();
  });

  it('读取失败 ⇒ fail-open 返回 null（不把异常抛给循环）', async () => {
    const lookup: AgentRoleLookup = {
      getByAgentId: async () => {
        throw new Error('db down');
      },
    };

    await expect(
      resolvePdcaRoleModelOverride('executor', lookup)
    ).resolves.toBeNull();
  });
});

describe('resolveRoleModel（默认执行器入口）', () => {
  it('有覆盖 ⇒ 用覆盖模型；编排器缓存避免重复读 DB', async () => {
    let calls = 0;
    const lookup: AgentRoleLookup = {
      getByAgentId: async () => {
        calls += 1;
        return role({ agentId: 'executor', model: 'override-model' });
      },
    };
    const cache = new Map<string, string | null>();

    await expect(
      resolveRoleModel({
        roleId: 'executor',
        taskType: 'chat',
        cache,
        lookup,
      })
    ).resolves.toBe('override-model');
    await expect(
      resolveRoleModel({
        roleId: 'executor',
        taskType: 'chat',
        cache,
        lookup,
      })
    ).resolves.toBe('override-model');
    expect(calls).toBe(1);
  });
});
