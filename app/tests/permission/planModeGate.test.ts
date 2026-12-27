import { describe, expect, it } from 'bun:test';
import {
  authorizeToolCall,
  checkPlanModeToolAccess,
  PLAN_MODE_READ_ONLY_CODE,
  type ToolPermissionPort,
} from '@openliri/infra/permission';

describe('checkPlanModeToolAccess', () => {
  it('非 plan 模式一律放行（含缺失 workMode）', () => {
    const mutating = { isReadOnly: () => false };
    expect(
      checkPlanModeToolAccess({
        workMode: 'do',
        toolName: 'file_write',
        args: {},
        tool: mutating,
      })
    ).toEqual({ allowed: true });
    expect(
      checkPlanModeToolAccess({
        toolName: 'file_write',
        args: {},
        tool: mutating,
      })
    ).toEqual({ allowed: true });
  });

  it('plan 模式放行只读工具', () => {
    expect(
      checkPlanModeToolAccess({
        workMode: 'plan',
        toolName: 'file_read',
        args: { path: '/ws/a.txt' },
        tool: { isReadOnly: (args) => args?.path === '/ws/a.txt' },
      })
    ).toEqual({ allowed: true });
  });

  it('plan 模式拒绝变更工具并给出结构化拒绝信息', () => {
    const result = checkPlanModeToolAccess({
      workMode: 'plan',
      toolName: 'file_write',
      args: { path: '/ws/a.txt' },
      tool: { isReadOnly: () => false },
    });
    expect(result.allowed).toBe(false);
    if (result.allowed) throw new Error('expected deny');
    expect(result.denyInfo.code).toBe(PLAN_MODE_READ_ONLY_CODE);
    expect(result.denyInfo.sourceKind).toBe('plan_mode');
    expect(result.reason).toContain('Plan');
    expect(result.reason).toContain('file_write');
  });

  it('plan 模式在工具缺失或 isReadOnly 抛错时 fail-closed 拒绝', () => {
    const missing = checkPlanModeToolAccess({
      workMode: 'plan',
      toolName: 'mystery_tool',
      args: {},
    });
    expect(missing.allowed).toBe(false);

    const throwing = checkPlanModeToolAccess({
      workMode: 'plan',
      toolName: 'throwing_tool',
      args: {},
      tool: {
        isReadOnly: () => {
          throw new Error('boom');
        },
      },
    });
    expect(throwing.allowed).toBe(false);
    if (!throwing.allowed) {
      expect(throwing.denyInfo.code).toBe(PLAN_MODE_READ_ONLY_CODE);
    }
  });

  it('plan 模式拒绝 isDestructive=true 的工具（即使 isReadOnly 误报 true）', () => {
    const result = checkPlanModeToolAccess({
      workMode: 'plan',
      toolName: 'weird_tool',
      args: {},
      tool: {
        isReadOnly: () => true,
        isDestructive: () => true,
      },
    });
    expect(result.allowed).toBe(false);
  });
});

describe('authorizeToolCall 的 Plan Mode 前置拒绝', () => {
  it('plan + 变更工具直接 deny，不调用权限端口', async () => {
    let calls = 0;
    const port: ToolPermissionPort = {
      checkPermissionForTool: async () => {
        calls += 1;
        return { allowed: true };
      },
    };
    const outcome = await authorizeToolCall(port, {
      toolName: 'file_write',
      args: { path: '/ws/a.txt' },
      context: {
        workMode: 'plan',
        tool: { isReadOnly: () => false },
      },
    });
    expect(outcome.allowed).toBe(false);
    if (outcome.allowed) throw new Error('expected deny');
    expect(outcome.kind).toBe('deny');
    expect(outcome.denyInfo?.code).toBe(PLAN_MODE_READ_ONLY_CODE);
    expect(calls).toBe(0);
  });

  it('do 或缺省模式仍走既有权限端口', async () => {
    let calls = 0;
    const port: ToolPermissionPort = {
      checkPermissionForTool: async () => {
        calls += 1;
        return { allowed: true };
      },
    };
    const doOutcome = await authorizeToolCall(port, {
      toolName: 'file_write',
      args: { path: '/ws/a.txt' },
      context: { workMode: 'do', tool: { isReadOnly: () => false } },
    });
    const absentOutcome = await authorizeToolCall(port, {
      toolName: 'file_write',
      args: { path: '/ws/a.txt' },
      context: { tool: { isReadOnly: () => false } },
    });
    expect(doOutcome.allowed).toBe(true);
    expect(absentOutcome.allowed).toBe(true);
    expect(calls).toBe(2);
  });
});
