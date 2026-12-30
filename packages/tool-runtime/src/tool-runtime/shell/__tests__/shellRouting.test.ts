import { describe, expect, test } from 'bun:test';
import {
  buildWrongShellRoutingDecision,
  isWrongShellRoutingEnabled,
  WRONG_SHELL_ROUTING_ENV_FLAG,
} from '../shellRouting';

describe('optional wrong-shell routing (Task 7)', () => {
  test('default off: no early routing decision', () => {
    expect(isWrongShellRoutingEnabled({})).toBe(false);
    expect(
      buildWrongShellRoutingDecision('windows-cmd', 'Get-ChildItem .', {})
    ).toBeNull();
  });

  test('flag on: deterministic PowerShell cmdlet in bash/cmd rejected with replacement', () => {
    const env = { [WRONG_SHELL_ROUTING_ENV_FLAG]: 'true' };
    expect(isWrongShellRoutingEnabled(env)).toBe(true);
    const decision = buildWrongShellRoutingDecision(
      'windows-cmd',
      'git status | Select-Object -First 5',
      env
    );
    expect(decision?.allowed).toBe(false);
    expect(decision?.code).toBe('wrong_shell');
    expect(decision?.replacementTool).toBe('powershell');
    expect(decision?.message).toContain('cmd.exe');
  });

  test('flag on: normal cmd command not rejected (no implicit executor switch)', () => {
    const env = { [WRONG_SHELL_ROUTING_ENV_FLAG]: 'true' };
    expect(
      buildWrongShellRoutingDecision('windows-cmd', 'dir /b', env)
    ).toBeNull();
  });
});
