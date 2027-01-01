import { describe, expect, it } from 'bun:test';
import type {
  ToolExecutionContext,
  ToolPermission,
} from '@openliri/infra/utils/toolContract/ToolTypes';
import {
  ToolPermissionManager,
  getGlobalToolPermissionManager,
} from '../../src/tools/security/ToolPermissionManager';

describe('ToolPermissionManager fail-closed（#2936 核心骨架权限 P0）', () => {
  const required = [{ type: 'tool', name: 'bash' }] as unknown as ToolPermission[];

  it('validatePermission 不再返回 allowed:true 放行桩', async () => {
    const manager = new ToolPermissionManager();
    const result = await manager.validatePermission(
      'bash',
      {} as ToolExecutionContext,
      required
    );

    expect(result.allowed).toBe(false);
    expect(result.grantedPermissions).toEqual([]);
    expect(result.deniedPermissions).toEqual(required);
    expect(result.reason).toContain('fail-closed');
  });

  it('全局实例同样 fail-closed', async () => {
    const result = await getGlobalToolPermissionManager().validatePermission(
      'bash',
      {} as ToolExecutionContext,
      []
    );

    expect(result.allowed).toBe(false);
    expect(result.grantedPermissions).toEqual([]);
    expect(result.reason).toContain('fail-closed');
  });
});
