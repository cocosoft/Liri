/**
 * PERM-6 领域路径校验边界：hooks SecurityManager.validatePath 不得用字符串前缀
 * 把工作区 / 白名单的相邻目录误判为界内。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { resolveProjectRoot } from '@openliri/infra/environment';
import { securityManager } from '../../../packages/hooks/src/hooks/utils/SecurityManager';

const originalOptions = securityManager.getOptions();
const originalSandbox = securityManager.getSandboxConfig();
const tempDirs: string[] = [];

afterEach(() => {
  securityManager.setOptions({ ...originalOptions });
  securityManager.setSandboxConfig({ ...originalSandbox });
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('hooks SecurityManager.validatePath 领域边界（PERM-6）', () => {
  test('工作区相邻前缀目录不得被当作界内', () => {
    const workspaceRoot = resolveProjectRoot();
    const sibling = `${workspaceRoot}-evil${sep}hook.sh`;

    expect(securityManager.validatePath(sibling).valid).toBe(false);
  });

  test('options.allowedPaths 仅允许真正位于目录内，拒绝相邻前缀', () => {
    const allowedDir = tempDir('hooks-allowed-');
    securityManager.setOptions({ allowedPaths: [allowedDir] });

    expect(securityManager.validatePath(join(allowedDir, 'ok.sh')).valid).toBe(
      true
    );
    expect(
      securityManager.validatePath(`${allowedDir}-evil${sep}x.sh`).valid
    ).toBe(false);
  });

  test('sandboxConfig.allowedPaths 同样拒绝相邻前缀', () => {
    const allowedDir = tempDir('hooks-sandbox-allowed-');
    securityManager.setOptions({ allowedPaths: [allowedDir] });
    securityManager.setSandboxConfig({ allowedPaths: [allowedDir] });

    expect(securityManager.validatePath(join(allowedDir, 'ok.sh')).valid).toBe(
      true
    );
    expect(
      securityManager.validatePath(`${allowedDir}-evil${sep}x.sh`).valid
    ).toBe(false);
  });

  test('blockedPaths / 路径穿越 / disableFileSystem 保持 fail-closed', () => {
    expect(securityManager.validatePath('/etc/passwd').valid).toBe(false);
    expect(
      securityManager.validatePath(
        join(resolveProjectRoot(), '..', 'escape.sh')
      ).valid
    ).toBe(false);

    securityManager.setOptions({ disableFileSystem: true });
    expect(
      securityManager.validatePath(join(resolveProjectRoot(), 'ok.sh')).valid
    ).toBe(false);
  });

  test('Windows 大小写变体不得绕过 blockedPaths', () => {
    if (process.platform !== 'win32') return;
    const blockedDir = tempDir('hooks-blocked-case-');
    securityManager.setOptions({ allowedPaths: [blockedDir] });
    securityManager.setSandboxConfig({ blockedPaths: [blockedDir] });

    const result = securityManager.validatePath(
      join(blockedDir.toUpperCase(), 'hook.sh')
    );

    expect(result.valid).toBe(false);
    expect(result.error).toContain('blocked');
  });
});
