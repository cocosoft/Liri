/**
 * 细粒度权限缓存跨实例失效回归（issue #126）
 *
 * 锁两件事：
 * ① 存储版本变化后，同一 manager 的同 context 判定必须立即反映新规则（不吃 5 分钟 TTLCache 旧值）；
 * ② 命令层风格的新管理器实例写入规则后，判定单例（另一实例共享同一存储目录）下一次判定立即生效。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FineGrainedPermissionManager,
  OperationType,
  PermissionAction,
  RoleType,
} from '@openliri/infra/permission';
import type {
  PermissionContext,
  PermissionRule as FineGrainedRule,
  PermissionStorage,
  Role,
} from '@openliri/infra/permission/Permission';
import { FilePermissionStorage } from '@openliri/infra/permission/FilePermissionStorage';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function context(): PermissionContext {
  return {
    userId: 'alice',
    role: RoleType.USER,
    resource: { id: 'bash', type: 'tool', name: 'bash' },
    operation: OperationType.EXECUTE,
    input: { command: 'echo hello' },
  } as unknown as PermissionContext;
}

function makeRule(overrides: Partial<FineGrainedRule> = {}): FineGrainedRule {
  return {
    id: 'rule-1',
    resourceId: 'bash',
    operation: OperationType.EXECUTE,
    action: PermissionAction.ALLOW,
    priority: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('细粒度权限缓存跨实例失效（issue #126）', () => {
  test('fake storage 版本变化后同 manager 立即读取新规则', async () => {
    const state: {
      roles: Role[];
      rules: FineGrainedRule[];
      version: string;
    } = {
      roles: [
        {
          id: 'user',
          name: RoleType.USER,
          permissions: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      rules: [],
      version: 'v1',
    };
    const storage = {
      getCacheVersion: async () => state.version,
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

    const manager = new FineGrainedPermissionManager(storage);
    const first = await manager.checkPermission(context());
    expect(first.action).toBe(PermissionAction.ASK);

    state.rules = [makeRule({ roleId: RoleType.USER })];
    state.version = 'v2';
    const second = await manager.checkPermission(context());
    expect(second.action).toBe(PermissionAction.ALLOW);
  });

  test('新实例写入规则后，共享目录的旧判定实例下一次立即生效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-perm-cache-'));
    tmpDirs.push(dir);
    const writer = new FineGrainedPermissionManager(
      new FilePermissionStorage(dir)
    );
    const reader = new FineGrainedPermissionManager(
      new FilePermissionStorage(dir)
    );

    const ctx = {
      userId: 'admin',
      role: RoleType.ADMIN,
      resource: { id: 'bash', type: 'tool', name: 'bash' },
      operation: OperationType.EXECUTE,
      input: { command: 'echo hello' },
    } as unknown as PermissionContext;

    const before = await reader.checkPermission(ctx);
    expect(before.action).toBe(PermissionAction.ASK);

    // 确保 rules.json mtime 发生变化（Windows 时间精度）
    await sleep(20);
    await writer.addRule(makeRule({ id: 'allow-admin-bash', roleId: 'admin' }));

    const after = await reader.checkPermission(ctx);
    expect(after.action).toBe(PermissionAction.ALLOW);
  });
});
