import { describe, expect, test } from 'bun:test';
import { isAllowedReadOnlyPowerShellForeach } from '../powerShellStatementParser';
import { isPowerShellReadOnlyCommand } from '../powerShellReadOnly';

describe('PowerShell readonly foreach (spec Task 4)', () => {
  test('allows readonly foreach and rejects writes/external/network/nested control', () => {
    for (const command of [
      "foreach ($f in Get-ChildItem .) { Select-String -Path $f.FullName -Pattern 'x' }",
      'foreach ($f in Get-ChildItem .) { $f | Measure-Object -Line }',
    ]) {
      expect(isAllowedReadOnlyPowerShellForeach(command)).toBe(true);
      expect(isPowerShellReadOnlyCommand(command)).toBe(true);
    }
    for (const command of [
      "foreach ($f in Get-ChildItem .) { Set-Content $f 'x' }",
      'foreach ($f in Get-ChildItem .) { Remove-Item $f }',
      'foreach ($f in Get-ChildItem .) { Start-Process notepad }',
      'foreach ($f in Get-ChildItem .) { Invoke-Expression $f }',
      'foreach ($f in Get-ChildItem .) { Invoke-WebRequest https://example.com }',
      'foreach ($f in Get-ChildItem .) { if ($f) { Get-Content $f } }',
    ]) {
      expect(isAllowedReadOnlyPowerShellForeach(command)).toBe(false);
      expect(isPowerShellReadOnlyCommand(command)).toBe(false);
    }
  });
});
