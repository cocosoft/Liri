import { describe, expect, test } from 'bun:test';
import {
  buildShellHint,
  buildWrongShellHint,
} from '../shellHints';

describe('unified shell hints (Task 2)', () => {
  test('windows cmd + PowerShell cmdlet => wrong_shell with powershell tool guidance', () => {
    const decision = buildWrongShellHint(
      'windows-cmd',
      'git status | Select-Object -First 5'
    );
    expect(decision.allowed).toBe(false);
    expect(decision.failureKind).toBe('tool_error');
    expect(decision.code).toBe('wrong_shell');
    expect(decision.replacementTool).toBe('powershell');
    expect(decision.message).toContain('cmd.exe');
    expect(decision.message).toContain('powershell 工具');
    expect(decision.message).not.toContain('环境不可用');
    expect(decision.message).not.toContain('安装依赖');
  });

  test('cmd + head does not recommend wrapping powershell -Command in bash', () => {
    const decision = buildWrongShellHint('windows-cmd', 'head -3 app.log');
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('wrong_shell');
    expect(decision.message).toContain('cmd.exe');
    expect(decision.message).not.toContain('powershell -Command');
    expect(decision.message).toMatch(/powershell 工具|file_read/);
  });

  test('PowerShell foreach hint gives readonly loop/pipeline/script alternatives', () => {
    const hint = buildShellHint({
      shell: 'powershell',
      code: 'ps_control_flow',
      command: 'foreach ($x in $items) { $x | Select-Object }',
      detail: 'foreach',
    });
    expect(hint).toContain('PowerShell');
    expect(hint).toMatch(/只读 foreach|管道/);
    expect(hint).toMatch(/node|python/);
  });

  test('path_not_found hint carries real shell display and file tools guidance', () => {
    const cmdHint = buildShellHint({
      shell: 'windows-cmd',
      code: 'path_not_found',
      command: 'dir output',
    });
    expect(cmdHint).toContain('cmd.exe');
    expect(cmdHint).toContain('目标不存在');
    expect(cmdHint).toContain('glob');
    const bashHint = buildShellHint({
      shell: 'posix-bash',
      code: 'path_not_found',
      command: 'ls missing',
    });
    expect(bashHint).toContain('bash');
    expect(bashHint).toContain('file_read');
  });

  test('redirects and command substitution point to file_write and safety reason', () => {
    const redirect = buildShellHint({
      shell: 'windows-cmd',
      code: 'redirect_denied',
      command: 'echo hi > out.txt',
    });
    expect(redirect).toContain('cmd.exe');
    expect(redirect).toContain('file_write');
    const substitution = buildShellHint({
      shell: 'posix-bash',
      code: 'command_substitution_denied',
      command: 'echo $(cat x)',
    });
    expect(substitution).toContain('bash');
    expect(substitution).toMatch(/file_write|拆分命令/);
  });
});
