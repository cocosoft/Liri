/**
 * P1（#2975）：BashTool 对可证明只读的 PowerShell 包裹复用只读快速路径。
 */
import { describe, expect, it } from 'bun:test';
import { BashTool } from '@openliri/tool-runtime/bash/BashTool';
import {
  isBashExecutionReadOnly,
  isReadOnlyPowerShellWrapperForBash,
} from '@openliri/tool-runtime/bash/bashReadOnly';

describe('P1 #2975 BashTool PowerShell 只读快速路径', () => {
  it('只读 PowerShell 包裹（含 cd 前缀）判为只读', () => {
    for (const command of [
      'powershell -Command "Get-ChildItem ."',
      'pwsh -Command "Get-Content a.txt | Select-Object -First 3"',
      'cd /d "C:\\work" && powershell -Command "Get-ChildItem ."',
    ]) {
      expect(isBashExecutionReadOnly(command), command).toBe(true);
      expect(isReadOnlyPowerShellWrapperForBash(command), command).toBe(true);
    }
    const tool = new BashTool();
    expect(
      tool.isReadOnly({ command: 'powershell -Command "Get-ChildItem ."' })
    ).toBe(true);
    expect(
      tool.sandboxCoversAsk({
        command: 'powershell -Command "Get-ChildItem ."',
      })
    ).toBe(true);
  });

  it('写操作 / 不可静态检查 / 多段命令维持非只读（继续进沙箱）', () => {
    for (const command of [
      'powershell -Command "Remove-Item x"',
      'powershell -EncodedCommand AAAA',
      'powershell -Command "Get-ChildItem ." && del x',
      'powershell -Command "Get-ChildItem ."; Remove-Item x',
    ]) {
      expect(isBashExecutionReadOnly(command), command).toBe(false);
      expect(isReadOnlyPowerShellWrapperForBash(command), command).toBe(false);
    }
  });

  it('任意 node -e 脚本不被误判为只读', () => {
    expect(isBashExecutionReadOnly('node -e "console.log(1)"')).toBe(false);
  });

  it('缺失/非字符串命令参数判为非只读（工具枚举 isReadOnly 无参不抛错）', () => {
    expect(isReadOnlyPowerShellWrapperForBash(undefined)).toBe(false);
    expect(isBashExecutionReadOnly(undefined)).toBe(false);
    const tool = new BashTool();
    expect(tool.isReadOnly()).toBe(false);
  });
});
