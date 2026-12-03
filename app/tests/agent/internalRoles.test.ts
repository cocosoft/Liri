/**
 * 内部编排角色登记（P2-3，2026-12-03）
 *
 * 内部角色必须可被目录枚举，但**不得**被当作可委派类型：
 * - id 唯一、描述非空；
 * - 覆盖 AgentSwarm 的 verifier / synthesizer。
 */
import { describe, expect, it } from 'bun:test';

import { INTERNAL_AGENT_ROLES } from '@modules/agent/internalRoles';

describe('INTERNAL_AGENT_ROLES', () => {
  it('id 唯一且描述非空', () => {
    const ids = INTERNAL_AGENT_ROLES.map((role) => role.agentId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const role of INTERNAL_AGENT_ROLES) {
      expect(role.agentId.length).toBeGreaterThan(0);
      expect(role.name.length).toBeGreaterThan(0);
      expect(role.description.length).toBeGreaterThan(0);
    }
  });

  it('覆盖 AgentSwarm verifier / synthesizer', () => {
    const ids = INTERNAL_AGENT_ROLES.map((role) => role.agentId);
    expect(ids).toContain('swarm-verifier');
    expect(ids).toContain('swarm-synthesizer');
  });

  it('不得与内置可委派类型同名（防止误以为可选）', () => {
    const ids = INTERNAL_AGENT_ROLES.map((role) => role.agentId);
    for (const builtin of [
      'general',
      'explore',
      'plan',
      'verification',
      'code-guide',
      'statusline-setup',
      'router',
    ]) {
      expect(ids).not.toContain(builtin);
    }
  });
});
