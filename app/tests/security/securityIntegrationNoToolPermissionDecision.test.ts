/**
 * PERM-3 回归：SecurityIntegration.checkSecurity 仅做安全分析+沙箱要求，
 * 不再依赖 SecurityPermissionView 做第二套工具执行授权判定。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SecurityIntegrationService } from '@openliri/infra/security';

describe('SecurityIntegration.checkSecurity 边界', () => {
  test('传入 toolName/input 也不触发第二套工具权限拒绝', async () => {
    const integration = new SecurityIntegrationService();
    const result = await integration.checkSecurity(
      'ls -la',
      'Bash',
      { command: 'ls -la' },
      undefined
    );

    expect(result.allowed).toBe(true);
    expect(result.permissionBehavior).toBe('allow');
  });

  test('源码不再依赖 SecurityPermissionView / checkToolPermission', () => {
    const src = readFileSync(
      join(
        import.meta.dir,
        '..',
        '..',
        '..',
        'packages',
        'infra',
        'src',
        'security',
        'SecurityIntegration.ts'
      ),
      'utf8'
    );

    expect(src).not.toContain('SecurityPermissionView');
    expect(src).not.toContain('checkToolPermission');
  });
});
