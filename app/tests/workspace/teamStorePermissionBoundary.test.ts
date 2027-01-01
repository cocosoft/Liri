/**
 * PERM-6 领域权限边界回归：TeamStore 角色权限属于团队领域授权，
 * 只回答成员在团队内的能力，不是工具执行授权内核。
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTeamStore } from '../../src/workspace/TeamStore';

const dir = mkdtempSync(join(tmpdir(), 'team-store-perm-'));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('TeamStore 领域权限边界（PERM-6）', () => {
  test('owner/admin/member/viewer 角色权限按领域规则判定', () => {
    const store = createTeamStore(dir);
    const team = store.create({
      workspaceId: 'ws-domain-boundary',
      name: '领域边界团队',
      description: '',
    });

    store.addMember(team.id, {
      id: 'owner-1',
      name: 'Owner',
      role: 'owner',
    });
    store.addMember(team.id, {
      id: 'admin-1',
      name: 'Admin',
      role: 'admin',
    });
    store.addMember(team.id, {
      id: 'member-1',
      name: 'Member',
      role: 'member',
    });
    store.addMember(team.id, {
      id: 'viewer-1',
      name: 'Viewer',
      role: 'viewer',
    });

    expect(store.hasPermission(team.id, 'owner-1', 'delete')).toBe(true);
    expect(store.hasPermission(team.id, 'owner-1', 'manage_team')).toBe(true);

    expect(store.hasPermission(team.id, 'admin-1', 'manage_members')).toBe(
      true
    );
    expect(store.hasPermission(team.id, 'admin-1', 'delete')).toBe(false);
    expect(store.hasPermission(team.id, 'admin-1', 'manage_team')).toBe(false);

    expect(store.hasPermission(team.id, 'member-1', 'read')).toBe(true);
    expect(store.hasPermission(team.id, 'member-1', 'write')).toBe(true);
    expect(store.hasPermission(team.id, 'member-1', 'manage_members')).toBe(
      false
    );

    expect(store.hasPermission(team.id, 'viewer-1', 'read')).toBe(true);
    expect(store.hasPermission(team.id, 'viewer-1', 'write')).toBe(false);

    expect(store.hasPermission(team.id, 'missing-member', 'read')).toBe(false);
    expect(store.hasPermission('missing-team', 'owner-1', 'read')).toBe(false);
  });

  test('团队角色状态持久化到文件，重载实例后保持一致', () => {
    const store = createTeamStore(dir);
    const team = store.create({
      workspaceId: 'ws-domain-boundary',
      name: '持久化团队',
      description: '',
    });
    store.addMember(team.id, {
      id: 'viewer-persisted',
      name: 'Viewer',
      role: 'viewer',
    });

    const reloaded = createTeamStore(dir);
    expect(reloaded.hasPermission(team.id, 'viewer-persisted', 'read')).toBe(
      true
    );
    expect(reloaded.hasPermission(team.id, 'viewer-persisted', 'write')).toBe(
      false
    );
  });
});
