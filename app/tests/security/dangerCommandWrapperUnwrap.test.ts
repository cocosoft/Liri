/**
 * P1（issue #2576 / #2560）：危险判定必须看**实际要执行的命令**。
 *
 * 修复前判定只取命令位字面前缀 ⇒ 下列包装形态全部漏判：
 *   `command git push …` / `builtin git push …` / `bash -lc "git push …"` /
 *   `powershell -Command "git push …"` / `git.exe push …` / `C:\…\git.exe push …` /
 *   `sudo -u root git push …`（对 git 危险配置面同源：`env git config …` 等）。
 *
 * 现口径：`canonicalizeCommandForDanger` 归一后判定；归一失败保持原文（只收紧）。
 */
import { describe, expect, it } from 'bun:test';
import {
  isDangerousApprovalCommand,
  isDangerousPrefixAmplifyingCommand,
  requiresApprovalDespiteSandbox,
} from '@openliri/infra/permission/commandPatterns';
import { isDangerousGitConfigSurface } from '@openliri/infra/security/patterns/gitCommandPolicy';

describe('#2576 包装形态不再绕过危险命令判定', () => {
  const dangerousWrappers = [
    'command git push --force origin main',
    'builtin git push --force origin main',
    'bash -lc "git push --force origin main"',
    'env git push --force origin main',
    'powershell -Command "git push --force origin main"',
    'git.exe push --force origin main',
    'C:\\Tools\\git.exe push --force origin main',
    '"C:\\Program Files\\Git\\cmd\\git.exe" push --force origin main',
    'sudo -u root git push --force origin main',
  ];

  it('判危险、要求审批、不提供前缀放大', () => {
    for (const command of dangerousWrappers) {
      expect(isDangerousApprovalCommand(command), command).toBe(true);
      expect(requiresApprovalDespiteSandbox(command), command).toBe(true);
      expect(isDangerousPrefixAmplifyingCommand(command), command).toBe(true);
    }
  });

  it('只读 / 查询形态不误伤', () => {
    for (const command of [
      'git status',
      'command -v git',
      'bash -lc "ls -la"',
      'sudo -u root ls /tmp',
    ]) {
      expect(isDangerousApprovalCommand(command), command).toBe(false);
    }
  });
});

describe('#2560 git 危险配置面覆盖包装形态', () => {
  it('包装后的写配置仍命中危险配置面', () => {
    for (const command of [
      'env git config core.pager evil',
      'command git config core.pager evil',
      'C:\\Tools\\git.exe config core.pager evil',
      'sudo git config --global core.pager evil',
      'bash -lc "git config core.pager evil"',
    ]) {
      expect(isDangerousGitConfigSurface(command), command).toBe(true);
      expect(isDangerousApprovalCommand(command), command).toBe(true);
    }
  });

  it('只读配置查询与普通命令不命中', () => {
    for (const command of [
      'git config --get core.pager',
      'git status',
      'command -v git',
    ]) {
      expect(isDangerousGitConfigSurface(command), command).toBe(false);
    }
  });
});
