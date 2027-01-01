/**
 * 工具系统状态中的权限信息必须来自统一权限内核（而非退役 ToolPermissionManager 常量）。
 */
import { describe, expect, test } from 'bun:test';
import { PermissionManager, PermissionMode } from '@openliri/infra/permission';
import { getToolSystemStatus } from '../../src/tools/index';

describe('getToolSystemStatus permissionManager 状态', () => {
  test('反映统一内核当前模式', () => {
    const pm = PermissionManager.getInstance();
    const original = pm.getMode();
    try {
      pm.setMode(PermissionMode.DONT_ASK);
      const status = getToolSystemStatus();
      expect(status.permissionManager).toEqual({
        mode: PermissionMode.DONT_ASK,
        delegate: 'PermissionManager',
      });
    } finally {
      pm.setMode(original);
    }
  });
});
