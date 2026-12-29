/**
 * #1903：PowerShell 只读查询带 -ErrorAction SilentlyContinue 时，非终止错误会让
 * pwsh 返回 exit 1（即使 stderr 为空、stdout 有结果）；不得判 tool_error。
 */
import { describe, expect, it } from 'bun:test';
import { resolvePowerShellFailureKind } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

const base = {
  isTimeout: false,
  sandboxInitDenied: false,
  sandboxWriteDenied: false,
};

describe('#1903 PowerShell 只读查询 exit 1 分类', () => {
  it('只读 + SilentlyContinue + exit 1 + stderr 空 ⇒ expected_nonzero_exit', () => {
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command:
          'Get-Command soffice -ErrorAction SilentlyContinue | Select-Object Source,Version',
        exitCode: 1,
        readOnly: true,
        stderr: '',
      })
    ).toBe('expected_nonzero_exit');
  });

  it('Ignore / -EA 缩写同样识别', () => {
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Get-ChildItem nope -ErrorAction Ignore',
        exitCode: 1,
        readOnly: true,
      })
    ).toBe('expected_nonzero_exit');
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Get-ChildItem nope -EA SilentlyContinue',
        exitCode: 1,
        readOnly: true,
      })
    ).toBe('expected_nonzero_exit');
  });

  it('负向：非只读 / exit 2 / 有 stderr / 未静默 ⇒ 仍 tool_error', () => {
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Set-Content a.txt x -ErrorAction SilentlyContinue',
        exitCode: 1,
        readOnly: false,
      })
    ).toBe('tool_error');
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Get-ChildItem nope -ErrorAction SilentlyContinue',
        exitCode: 2,
        readOnly: true,
      })
    ).toBe('tool_error');
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Get-ChildItem nope -ErrorAction SilentlyContinue',
        exitCode: 1,
        readOnly: true,
        stderr: 'Access denied',
      })
    ).toBe('tool_error');
    expect(
      resolvePowerShellFailureKind({
        ...base,
        command: 'Get-ChildItem nope',
        exitCode: 1,
        readOnly: true,
      })
    ).toBe('tool_error');
  });
});
