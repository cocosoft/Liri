/**
 * PDCA 内置角色目录守卫（2026-12-03，Agent 治理 P2）
 *
 * 目标：4 个角色（planner / executor / reviewer / verifier）必须有稳定 ID、
 * 非空提示词，并通过 `resolvePdcaRole` 解析；未知 ID 必须 fail-fast。
 */
import { describe, expect, it } from 'bun:test';
import {
  PDCA_ROLES,
  resolvePdcaRole,
  roleIdForPdcaPhase,
} from '@openliri/agent/pdcaRoles';

describe('PDCA 内置角色目录', () => {
  it('包含 planner / executor / reviewer / verifier，且 ID 与键一致', () => {
    const roles = Object.values(PDCA_ROLES);
    expect(roles.map((r) => r.roleId).sort()).toEqual([
      'executor',
      'planner',
      'reviewer',
      'verifier',
    ]);
    for (const role of roles) {
      expect(role.name.length).toBeGreaterThan(0);
      expect(role.systemPrompt.length).toBeGreaterThan(0);
    }
  });

  it('resolvePdcaRole 命中已知角色，未知角色 fail-fast', () => {
    expect(resolvePdcaRole('planner').phase).toBe('plan');
    expect(resolvePdcaRole('executor').useTools).toBe(true);
    expect(() => resolvePdcaRole('decider')).toThrow('未知 PDCA 角色');
  });

  it('阶段 → 角色归因：plan/execute/review 有角色，decide/终态无角色', () => {
    expect(roleIdForPdcaPhase('plan')).toBe('planner');
    expect(roleIdForPdcaPhase('plan_pending')).toBe('planner');
    expect(roleIdForPdcaPhase('execute')).toBe('executor');
    expect(roleIdForPdcaPhase('review')).toBe('reviewer');
    expect(roleIdForPdcaPhase('decide')).toBeNull();
    expect(roleIdForPdcaPhase('completed')).toBeNull();
  });
});
