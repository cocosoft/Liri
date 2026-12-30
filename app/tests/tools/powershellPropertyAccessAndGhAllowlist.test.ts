/**
 * PowerShell 纯属性/索引表达式放行与 bash gh 白名单回归
 * （issue #2620 / #2613）。
 */
import { describe, expect, it } from 'bun:test';
import { isReadOnlyPropertyAccessExpression } from '@openliri/tool-runtime/PowerShellTool/powerShellStatementParser';
import { isBaseCommandAllowed } from '@openliri/tool-runtime/bash/bashCommandPolicy';

describe('PowerShell 纯属性访问表达式（issue #2620）', () => {
  it('放行只读属性/索引访问，拒绝含赋值/管道的表达式', () => {
    expect(isReadOnlyPropertyAccessExpression('$env:GITHUB_TOKEN.Length')).toBe(
      true
    );
    expect(isReadOnlyPropertyAccessExpression('$obj.Property')).toBe(true);
    expect(isReadOnlyPropertyAccessExpression('$arr[0].Name')).toBe(true);
    expect(isReadOnlyPropertyAccessExpression('$obj.Prop = "x"')).toBe(false);
    expect(isReadOnlyPropertyAccessExpression('$obj.Prop | Out-File x')).toBe(
      false
    );
    expect(isReadOnlyPropertyAccessExpression('$(Get-Date).Day')).toBe(false);
  });
});

describe('bash 白名单 gh（issue #2613）', () => {
  it('允许 gh 基命令', () => {
    expect(isBaseCommandAllowed('gh')).toBe(true);
  });
});
