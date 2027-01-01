/**
 * 治理层权限判定回归：`ask` 不是 `allow`，必须 fail-closed（与 ToolExecutor.checkPermissions 同口径）。
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { GovernanceManager } from '@modules/governance/managers/GovernanceManager';

const tool = {
  name: 'BashTool',
  getInfo: () => ({ name: 'BashTool' }),
} as never;

const context = {
  toolUseId: 'gov-ask-1',
  toolName: 'BashTool',
  input: { command: 'rm -rf /tmp/x' },
  permissionMode: 'default',
} as never;

describe('GovernanceManager 权限判定：ask fail-closed', () => {
  test('canExecute：checkPermission 返回 ask ⇒ allowed:false 并保留原因', async () => {
    const manager = GovernanceManager.getInstance();
    const pm = manager.getPermissionManager();
    const spy = spyOn(pm, 'checkPermission').mockResolvedValue({
      type: 'ask',
      reason: 'needs approval',
    } as never);
    try {
      const result = await manager.canExecute(tool, context);
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('needs approval');
    } finally {
      spy.mockRestore();
    }
  });

  test('executeGovernanceCheck：checkPermission 返回 ask ⇒ 记入 violations', async () => {
    const manager = GovernanceManager.getInstance();
    const pm = manager.getPermissionManager();
    const spy = spyOn(pm, 'checkPermission').mockResolvedValue({
      type: 'ask',
      reason: 'needs approval',
    } as never);
    try {
      const result = await manager.executeGovernanceCheck(tool, context);
      expect(result.allowed).toBe(false);
      expect(result.violations.join('; ')).toContain('needs approval');
    } finally {
      spy.mockRestore();
    }
  });
});
