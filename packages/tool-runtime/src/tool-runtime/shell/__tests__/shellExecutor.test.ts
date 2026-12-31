import { describe, expect, test } from 'bun:test';
import {
  decodeShellOutput,
  normalizeShellFailureKind,
  runShellProcess,
  truncateShellOutput,
} from '../shellExecutor';
import {
  getShellDiagnostics,
  recordShellExecution,
  resetShellDiagnosticsForTest,
  toShellFailureKind,
} from '../shellDiagnostics';
import {
  buildWindowsShellSandboxEnv,
  classifyWindowsSandboxFailure,
} from '../windowsShellSandbox';

describe('shell executor shared helpers (Task 5)', () => {
  test('aborted/timeout/nonzero/success failureKind classification', () => {
    expect(normalizeShellFailureKind({ aborted: true })).toBe('aborted');
    expect(normalizeShellFailureKind({ timedOut: true })).toBe('timeout');
    expect(normalizeShellFailureKind({ exitCode: 0 })).toBe('success');
    expect(normalizeShellFailureKind({ exitCode: 1 })).toBe('tool_error');
    expect(
      normalizeShellFailureKind({ exitCode: 1, expectedNonzeroExit: true })
    ).toBe('expected_nonzero_exit');
    expect(
      normalizeShellFailureKind({ errorCode: 'ENOENT' })
    ).toBe('env_unavailable');
  });

  test('unified output truncation notice mentions head/tail', () => {
    const out = truncateShellOutput('a'.repeat(200), 'b'.repeat(200), {
      maxChars: 80,
    });
    expect(out.truncated).toBe(true);
    expect(out.stdout).toContain('输出已截断');
    expect(out.stdout).toContain('head/tail');
  });

  test('GBK and UTF-8 decoding both work', () => {
    const utf8 = Buffer.from('你好 UTF-8', 'utf8');
    expect(decodeShellOutput(utf8)).toContain('你好 UTF-8');
    // GBK "你好" = C4 E3 BA C3
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]);
    expect(decodeShellOutput(gbk)).toBe('你好');
  });

  test('diagnostics track aborted separately from tool errors', () => {
    resetShellDiagnosticsForTest();
    recordShellExecution({
      shell: 'windows-cmd',
      status: 'error',
      failureKind: 'tool_error',
      code: 'wrong_shell',
      durationMs: 10,
    });
    recordShellExecution({
      shell: 'powershell',
      status: 'aborted',
      failureKind: 'aborted',
      code: 'aborted',
      durationMs: 20,
    });
    const snapshot = getShellDiagnostics();
    expect(snapshot.toolErrors).toBe(1);
    expect(snapshot.aborted).toBe(1);
    expect(snapshot.byShell['windows-cmd']?.total).toBe(1);
    expect(snapshot.byCode.wrong_shell).toBe(1);
  });

  test('runShellProcess supports adapter spawnSpec override', async () => {
    const result = await runShellProcess(
      { shell: 'pwsh', command: 'ignored-display-command' },
      {
        spawnSpec: {
          program: process.execPath,
          args: ['-e', 'console.log("adapter-ok")'],
        },
      }
    );
    expect(result.status).toBe('success');
    expect(result.stdout).toContain('adapter-ok');
  });

  test('shared Windows sandbox env and structured failure attribution', () => {
    const env = buildWindowsShellSandboxEnv({
      PATH: 'C:\\Windows',
      TEMP: 'C:\\Users\\x\\AppData\\Local\\Temp',
    });
    expect(env.TEMP).toBe(env.TMP);
    expect(env.TEMP).toBe(env.TMPDIR);
    expect(env.TEMP).not.toBe('C:\\Users\\x\\AppData\\Local\\Temp');
    const low = classifyWindowsSandboxFailure(
      'Low Mandatory Level integrity label on workspace'
    );
    expect(low.failureKind).toBe('sandbox_integrity_blocked');
    expect(low.message).toMatch(/icacls|完整性/);
    expect(toShellFailureKind('sandbox_integrity_blocked')).toBe(
      'sandbox_integrity_blocked'
    );
    expect(
      normalizeShellFailureKind({
        exitCode: 1,
        errorMessage: 'Low Mandatory Level integrity label',
      })
    ).toBe('sandbox_integrity_blocked');
    const icacls = classifyWindowsSandboxFailure(
      'icacls failed: Access is denied'
    );
    expect(icacls.failureKind).toBe('env_unavailable');
    expect(icacls.message).toMatch(/可操作|修复|icacls/);
    expect(
      classifyWindowsSandboxFailure('integrity probe unavailable').failureKind
    ).not.toBe('sandbox_integrity_blocked');
  });
});
