/**
 * PERM-3 回归：SecurityIntegration.checkSecurity 不再做第二套工具执行授权判定。
 *
 * 工具执行授权只走统一内核（authorizeToolCall / checkPermissionForTool）；
 * `SecurityPermissionView` 仅保留为安全模块的只读同步视图/兼容查询。
 */
import { describe, expect, spyOn, test } from 'bun:test';
import {
  SecurityIntegrationService,
  SecurityPermissionView,
} from '@openliri/infra/security';

describe('SecurityIntegration 不再调用 SecurityPermissionView 做工具授权', () => {
  test('checkSecurity 仅做安全分析+沙箱判定，不调用 checkToolPermission', async () => {
    const view = SecurityPermissionView.getInstance();
    const permissionSpy = spyOn(view, 'checkToolPermission').mockImplementation(
      () => false
    );
    try {
      const integration = new SecurityIntegrationService();
      const result = await integration.checkSecurity(
        'ls -la',
        'Bash',
        { command: 'ls -la' },
        undefined
      );

      expect(permissionSpy).not.toHaveBeenCalled();
      expect(result.allowed).toBe(true);
      expect(result.permissionBehavior).toBe('allow');
    } finally {
      permissionSpy.mockRestore();
    }
  });
});
