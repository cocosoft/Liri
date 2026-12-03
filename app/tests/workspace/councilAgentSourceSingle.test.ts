/**
 * Council Agent 来源单一（Agent 治理 P1-3，2026-12-03）
 *
 * 锁两件事：
 *  ① Council 的参会角色只来自 DB `agent_roles`（`listEnabled`）；
 *  ② 无启用角色时**显式失败**，不得静默回退到硬编码默认名单或 `AgentRegistry`
 *     —— 否则用户在「Agent 管理」禁用全部角色后，议会仍会拿默认 5 人开会。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CouncilEngine } from '../../src/workspace/CouncilEngine';
import { CouncilOrchestrator } from '../../src/workspace/CouncilOrchestrator';
import { getAgentRoleStore } from '../../src/workspace/AgentRoleStore';

const SRC = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/workspace'
);

describe('Council Agent 来源单一（P1-3）', () => {
  it('源码不得再保留硬编码默认名单 / 注册表引导', () => {
    const src = readFileSync(join(SRC, 'CouncilOrchestrator.ts'), 'utf-8');
    expect(src.includes('DEFAULT_AGENTS')).toBe(false);
    expect(src.includes('bootstrapAgentRegistry')).toBe(false);
  });

  it('无启用角色时显式失败（不回退硬编码默认值）', async () => {
    const store = getAgentRoleStore();
    await store.init();
    const enabled = await store.listEnabled();
    expect(enabled.length).toBeGreaterThan(0); // 首次初始化已播种 5 个默认角色

    const disabled: string[] = [];
    try {
      for (const role of enabled) {
        if (!role.id) continue;
        await store.update(role.id, { enabled: false });
        disabled.push(role.id);
      }

      const orchestrator = new CouncilOrchestrator(new CouncilEngine(() => {}));
      await expect(
        orchestrator.startCouncil('ws-source-single', 'topic', 'ctx')
      ).rejects.toThrow('没有启用的 Agent 角色');
    } finally {
      for (const id of disabled) {
        await store.update(id, { enabled: true });
      }
    }
  });
});
