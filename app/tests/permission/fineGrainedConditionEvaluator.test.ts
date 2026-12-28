/**
 * 细粒度权限条件求值安全回归（issue #114）
 *
 * 锁四件事：
 * ① 条件字符串不再走 eval/new Function：恶意 JS 表达式不会执行；
 * ② 声明式 JSON 条件可正常匹配（includes/eq/...）；
 * ③ 非法路径（__proto__ 等）与非法操作符被拒绝，不误命中；
 * ④ 决策缓存键区分 input/environment，不同输入不会复用同一条件判定结果。
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  FineGrainedPermissionManager,
  OperationType,
  PermissionAction,
  RoleType,
} from '@openliri/infra/permission';
import type { PermissionContext } from '@openliri/infra/permission/Permission';
import type {
  PermissionStorage,
  Role,
  PermissionRule as FineGrainedRule,
} from '@openliri/infra/permission/Permission';

interface FakeState {
  roles: Role[];
  rules: FineGrainedRule[];
}

const state: FakeState = { roles: [], rules: [] };

const fakeStorage = {
  getUser: async (userId: string) => ({
    id: userId,
    name: userId,
    roles: [RoleType.USER],
    permissions: [],
    createdAt: 1,
    updatedAt: 1,
  }),
  getRoleByName: async (name: string) =>
    state.roles.find((role) => role.name === name) ?? null,
  getRulesByResource: async (resourceId: string) =>
    state.rules.filter((rule) => rule.resourceId === resourceId),
  getRulesByRole: async (roleId: string) =>
    state.rules.filter((rule) => rule.roleId === roleId),
  getRulesByUser: async (userId: string) =>
    state.rules.filter((rule) => rule.userId === userId),
} as unknown as PermissionStorage;

function role(name: RoleType): Role {
  return {
    id: name,
    name,
    permissions: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

function rule(
  condition: string,
  overrides: Partial<FineGrainedRule> = {}
): FineGrainedRule {
  return {
    id: `rbac_${state.rules.length + 1}`,
    resourceId: 'bash',
    operation: OperationType.EXECUTE,
    action: PermissionAction.DENY,
    priority: 0,
    condition,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function context(input: Record<string, unknown>): PermissionContext {
  return {
    userId: 'alice',
    role: RoleType.USER,
    resource: {
      id: 'bash',
      type: 'tool',
      name: 'bash',
    },
    operation: OperationType.EXECUTE,
    input,
  } as unknown as PermissionContext;
}

beforeEach(() => {
  state.roles = [role(RoleType.USER)];
  state.rules = [];
  delete (globalThis as Record<string, unknown>)['__liri_eval_pwned'];
});

describe('细粒度权限条件求值安全（issue #114）', () => {
  test('恶意 JS 条件不执行：不设置全局标记，规则不匹配', async () => {
    state.rules = [
      rule('(()=>{globalThis.__liri_eval_pwned = true; return true;})()'),
    ];
    const manager = new FineGrainedPermissionManager(fakeStorage);

    const decision = await manager.checkPermission(
      context({ command: 'echo hello' })
    );

    expect((globalThis as Record<string, unknown>)['__liri_eval_pwned']).toBe(
      undefined
    );
    // 2026-12-29：非法条件一律 fail-closed（按规则行为 DENY）
    expect(decision.action).toBe(PermissionAction.DENY);
  });

  test('声明式 JSON 条件正确匹配 includes', async () => {
    state.rules = [
      rule(
        JSON.stringify({
          path: 'input.command',
          op: 'includes',
          value: 'rm -rf',
        })
      ),
    ];
    const manager = new FineGrainedPermissionManager(fakeStorage);

    const dangerous = await manager.checkPermission(
      context({ command: 'rm -rf /tmp/demo' })
    );
    const harmless = await manager.checkPermission(
      context({ command: 'echo hello' })
    );

    expect(dangerous.action).toBe(PermissionAction.DENY);
    expect(harmless.action).not.toBe(PermissionAction.DENY);
  });

  test('条件决策缓存按 input 隔离（TTL 内不同输入不得复用）', async () => {
    state.rules = [
      rule(
        JSON.stringify({
          path: 'input.command',
          op: 'includes',
          value: 'rm -rf',
        })
      ),
    ];
    const manager = new FineGrainedPermissionManager(fakeStorage);

    const first = await manager.checkPermission(
      context({ command: 'echo hello' })
    );
    const second = await manager.checkPermission(
      context({ command: 'rm -rf /tmp/demo' })
    );

    expect(first.action).not.toBe(PermissionAction.DENY);
    expect(second.action).toBe(PermissionAction.DENY);
  });

  test('原型链路径与非法操作符被拒绝（不误命中且 fail-closed）', async () => {
    state.rules = [
      rule(
        JSON.stringify({
          path: 'input.__proto__.polluted',
          op: 'exists',
        })
      ),
    ];
    const manager = new FineGrainedPermissionManager(fakeStorage);
    expect(
      (await manager.checkPermission(context({ command: 'echo' }))).action
    ).toBe(PermissionAction.DENY);

    state.rules = [
      rule(
        JSON.stringify({
          path: 'input.command',
          op: 'constructor',
          value: 'echo',
        })
      ),
    ];
    // 非法操作符同样 fail-closed
    expect(
      (await manager.checkPermission(context({ command: 'echo' }))).action
    ).toBe(PermissionAction.DENY);
  });
});
