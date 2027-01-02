/**
 * 只读 WMI/CIM 诊断（查端口/进程）不应被安全分析器一刀切；
 * 写操作与方法调用（可创建/修改进程）仍必须 deny。
 */
import { describe, expect, it } from 'bun:test';
import { evaluatePowerShellSecurity } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

describe('PowerShell 安全分析器：WMI/CIM 只读与写操作区分', () => {
  it('Get-CimInstance / Get-WmiObject 只读查询允许', () => {
    for (const command of [
      'Get-CimInstance Win32_Process -Filter "Name like \'%node%\'" | Select-Object ProcessId,Name',
      'Get-CimInstance Win32_Process',
      'Get-WmiObject -Class Win32_Process',
    ]) {
      const decision = evaluatePowerShellSecurity(command);
      expect(decision.allowed, command).toBe(true);
    }
  });

  it('Invoke/Set/New/Remove WMI/CIM 方法与写操作保持 deny', () => {
    for (const command of [
      'Invoke-WmiMethod -Class Win32_Process -Name Create -ArgumentList calc.exe',
      'Set-WmiInstance -Class Win32_Process -Arguments @{ }',
      'Invoke-CimMethod -ClassName Win32_Process -MethodName Create',
      'Remove-CimInstance -Query "SELECT * FROM Win32_Process"',
    ]) {
      const decision = evaluatePowerShellSecurity(command);
      expect(decision.allowed, command).toBe(false);
      expect(decision.behavior, command).toBe('deny');
    }
  });
});
