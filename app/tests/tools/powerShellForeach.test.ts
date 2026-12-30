import { describe, expect, test } from 'bun:test';
import { isAllowedReadOnlyPowerShellForeach } from '@openliri/tool-runtime/PowerShellTool/powerShellStatementParser';
import { isPowerShellReadOnlyCommand } from '@openliri/tool-runtime/PowerShellTool/powerShellReadOnly';

describe('PowerShell readonly foreach AST (Task 4)', () => {
  test('allows readonly foreach with readonly cmdlets', () => {
    expect(
      isAllowedReadOnlyPowerShellForeach(
        "foreach ($f in Get-ChildItem .) { Select-String -Path $f.FullName -Pattern 'x' }"
      )
    ).toBe(true);
    expect(
      isPowerShellReadOnlyCommand(
        "foreach ($f in Get-ChildItem .) { Select-String -Path $f.FullName -Pattern 'x' }"
      )
    ).toBe(true);
  });

  test('rejects write, external process, command substitution, nested block', () => {
    for (const command of [
      "foreach ($f in Get-ChildItem .) { Set-Content $f 'x' }",
      'foreach ($f in Get-ChildItem .) { node $f }',
      'foreach ($f in Get-ChildItem .) { $(Get-Date) }',
      'foreach ($f in Get-ChildItem .) { if ($f) { Get-Content $f } }',
      'foreach ($f in Get-ChildItem .) { Remove-Item $f }',
    ]) {
      expect(isAllowedReadOnlyPowerShellForeach(command)).toBe(false);
      expect(isPowerShellReadOnlyCommand(command)).toBe(false);
    }
  });

  test('ForEach-Object simple property projection is readonly; write op in block is not', () => {
    expect(
      isPowerShellReadOnlyCommand(
        'Get-ChildItem . | ForEach-Object { $_.Name }'
      )
    ).toBe(true);
    expect(
      isPowerShellReadOnlyCommand(
        'Get-ChildItem . | ForEach-Object { Set-Content $_ "x" }'
      )
    ).toBe(false);
  });
});
