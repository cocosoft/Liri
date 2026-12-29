/**
 * #1881：PowerShell 只读方法白名单补齐 ReadLine，StreamReader 场景落到
 * 静态类型白名单并给出 Get-Content 出路提示。
 */
import { describe, expect, it } from 'bun:test';
import { explainPowerShellNotAllowed } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

describe('#1881 PowerShell ReadLine 诊断', () => {
  it('StreamReader::new(...).ReadLine() 不再误报 .readline，命中静态类型白名单', () => {
    const result = explainPowerShellNotAllowed(
      "$reader=[System.IO.StreamReader]::new('a.log'); $reader.ReadLine()"
    );
    expect(result?.kind).toBe('static');
    expect(result?.reason).toContain('System.IO.StreamReader::new');
    expect(result?.reason).toContain('Get-Content');
    expect(result?.reason).not.toContain('.readline(…)');
  });

  it('单纯 ReadLine/ReadToEnd 方法名本身不再被方法白名单拒绝', () => {
    expect(explainPowerShellNotAllowed('$reader.ReadLine()')).toBeNull();
    expect(explainPowerShellNotAllowed('$reader.ReadToEnd()')).toBeNull();
  });
});
