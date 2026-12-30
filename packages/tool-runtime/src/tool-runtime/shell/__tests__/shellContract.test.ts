import { describe, expect, test } from 'bun:test';
import {
  getShellCapability,
  shellDisplayName,
  type ShellExecutionResult,
  type ShellFailureKind,
  type ShellKind,
} from '../index';

describe('shell contract and capability matrix', () => {
  test('four shell kinds expose distinct capability matrix', () => {
    const kinds: ShellKind[] = [
      'posix-bash',
      'windows-cmd',
      'powershell',
      'pwsh',
    ];
    expect(new Set(kinds.map(shellDisplayName)).size).toBe(4);

    const bash = getShellCapability('posix-bash');
    expect(bash.supportsPosixBuiltins).toBe(true);
    expect(bash.supportsPowerShellCmdlets).toBe(false);
    expect(bash.supportsPipelines).toBe(true);

    const cmd = getShellCapability('windows-cmd');
    expect(cmd.supportsPosixBuiltins).toBe(false);
    expect(cmd.supportsPowerShellCmdlets).toBe(false);
    expect(cmd.supportsPipelines).toBe(true);
    expect(cmd.supportsControlFlow).toBe('none');

    const ps = getShellCapability('powershell');
    expect(ps.supportsPosixBuiltins).toBe(false);
    expect(ps.supportsPowerShellCmdlets).toBe(true);
    expect(ps.supportsControlFlow).toBe('readonly-ast');
    const pwsh = getShellCapability('pwsh');
    expect(pwsh).toEqual({
      ...ps,
      shell: 'pwsh',
      displayName: 'PowerShell',
    });
  });

  test('failure kinds and execution result shape are stable', () => {
    const kinds: ShellFailureKind[] = [
      'success',
      'safety_blocked',
      'permission_denied',
      'env_unavailable',
      'not_found',
      'tool_error',
      'timeout',
      'aborted',
      'expected_nonzero_exit',
    ];
    expect(kinds).toHaveLength(9);
    const result: ShellExecutionResult = {
      shell: 'windows-cmd',
      status: 'error',
      failureKind: 'safety_blocked',
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 0,
    };
    expect(result.failureKind).toBe('safety_blocked');
  });
});
