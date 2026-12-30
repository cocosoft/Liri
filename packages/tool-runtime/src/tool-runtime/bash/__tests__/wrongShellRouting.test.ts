import { describe, expect, test } from 'bun:test';
import {
  buildWrongShellRoutingDecision,
  buildWrongShellRoutingResult,
  WRONG_SHELL_ROUTING_ENV_FLAG,
} from '../../shell/shellRouting';
import { buildWrongShellHint } from '../../shell/shellHints';

describe('wrong-shell routing (spec Task 7)', () => {
  test('default off: no implicit executor switch', () => {
    expect(
      buildWrongShellRoutingDecision('windows-cmd', 'Get-ChildItem .', {})
    ).toBeNull();
    expect(
      buildWrongShellRoutingResult('windows-cmd', 'Get-ChildItem .', {})
    ).toBeNull();
  });

  test('flag on: deterministic cmdlet in bash/cmd rejected with replacement tool', () => {
    const env = { [WRONG_SHELL_ROUTING_ENV_FLAG]: 'true' };
    const decision = buildWrongShellRoutingDecision(
      'windows-cmd',
      'git status | Select-Object -First 5',
      env
    );
    expect(decision?.allowed).toBe(false);
    expect(decision?.code).toBe('wrong_shell');
    expect(decision?.failureKind).toBe('tool_error');
    expect(decision?.replacementTool).toBe('powershell');
    expect(decision?.message).toContain('cmd.exe');
    expect(decision?.message).toContain('powershell 工具');
    expect(decision?.message).not.toMatch(/环境不可用|安装依赖/);
    const result = buildWrongShellRoutingResult(
      'windows-cmd',
      'Get-ChildItem .',
      env
    );
    expect(result).not.toBeNull();
    expect(result?.error).toContain('cmd.exe');
  });

  test('flag on: normal cmd command not rejected', () => {
    const env = { [WRONG_SHELL_ROUTING_ENV_FLAG]: 'true' };
    expect(
      buildWrongShellRoutingDecision('windows-cmd', 'dir /b', env)
    ).toBeNull();
  });

  test('wrong shell hint: PowerShell POSIX command points to PowerShell/file tools', () => {
    const decision = buildWrongShellHint('powershell', 'head -3 app.log');
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('wrong_shell');
    expect(decision.message).toMatch(/PowerShell|Get-Content|file_read/);
  });
});
