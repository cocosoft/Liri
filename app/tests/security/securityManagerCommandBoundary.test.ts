/**
 * PERM-6 领域命令校验边界：SecurityManager.validateCommand 需按命令基名 +
 * Windows 可执行后缀归一后匹配 blocked 命令，不能被大小写或路径绕过。
 */
import { afterEach, describe, expect, test } from 'bun:test';

import { securityManager } from '../../../packages/hooks/src/hooks/utils/SecurityManager';

const originalOptions = securityManager.getOptions();
const originalSandbox = securityManager.getSandboxConfig();

afterEach(() => {
  securityManager.setOptions({ ...originalOptions });
  securityManager.setSandboxConfig({ ...originalSandbox });
});

describe('hooks SecurityManager.validateCommand 领域边界（PERM-6）', () => {
  test('FORMAT.COM 大小写/后缀变体不得绕过 format 拦截', () => {
    securityManager.setSandboxConfig({ blockedCommands: ['format'] });

    expect(securityManager.validateCommand('FORMAT.COM').valid).toBe(false);
  });

  test('带路径的可执行名按基名匹配 blocked 命令', () => {
    securityManager.setSandboxConfig({ blockedCommands: ['format'] });

    expect(
      securityManager.validateCommand('C:\\Windows\\System32\\FORMAT.COM /q')
        .valid
    ).toBe(false);
  });

  test('未命中 blocked 的普通命令保持允许', () => {
    securityManager.setSandboxConfig({ blockedCommands: ['format'] });

    expect(securityManager.validateCommand('ls -la').valid).toBe(true);
  });
});
