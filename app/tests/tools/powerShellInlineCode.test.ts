/**
 * Issue #2815：PowerShell 对 python -c 等内联解释器应与 Bash 同口径（转审批/带替代提示），
 * 不再直接硬拒。
 */
import { describe, expect, it } from 'bun:test';
import { evaluatePowerShellSecurity } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

describe('PowerShell 内联代码策略（#2815）', () => {
  it('python -c 不再被沙箱检查硬拒，转为 ask 且带可执行替代', () => {
    const d = evaluatePowerShellSecurity('python -c "print(1)"');
    expect(d.allowed).toBe(false);
    expect(d.behavior).toBe('ask');
    expect(String(d.message ?? '')).toContain('内联代码请先写入脚本文件');
  });

  it('node -e 同样按确认通道处理', () => {
    const d = evaluatePowerShellSecurity('node -e "console.log(1)"');
    expect(d.behavior).toBe('ask');
    expect(String(d.message ?? '')).toContain('内联代码请先写入脚本文件');
  });
});
