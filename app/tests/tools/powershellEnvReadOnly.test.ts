/**
 * 2026-12-08：`[Environment]` 读取类静态方法放行（真机 `session_mxene16h360a2fef4b`）。
 *
 * 模型查询 `LIRI_HOME` 时写了 `[Environment]::GetEnvironmentVariable(...)`，
 * 被静态类型白名单整类拒绝并归 `tool_error`。读取无副作用，应放行；
 * `SetEnvironmentVariable` 等写入仍 fail-closed。
 */
import { describe, expect, it } from 'bun:test';

import { explainPowerShellNotAllowed } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

describe('[Environment] 只读方法白名单', () => {
  it('GetEnvironmentVariable ⇒ 允许', () => {
    expect(
      explainPowerShellNotAllowed(
        "[Environment]::GetEnvironmentVariable('LIRI_HOME','User')"
      )
    ).toBeNull();
  });

  it('SetEnvironmentVariable ⇒ 仍拒绝（不扩大副作用面）', () => {
    const result = explainPowerShellNotAllowed(
      "[Environment]::SetEnvironmentVariable('X','1')"
    );
    expect(result).not.toBeNull();
    expect(result?.reason).toContain('只读类型白名单');
  });
});
