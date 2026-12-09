/**
 * FIX-15（2026-10-27）：bash 里**单条** `powershell|pwsh -Command "…"` 的两道闸结论必须一致。
 *
 * 真机现场（会话 `session_mvq91mtme1e76c5808`，10:13:59Z / 10:14:03Z）：
 *   `powershell -Command "Get-ChildItem C:\ -Directory … | Select-Object …"`
 *   → G-07 的 PowerShell 安全链判 **allow**（`evaluatePowerShellSecurity` 实测 allowed=true）
 *   → 紧接着 `BashSecurityAnalyzer` 用 bash 只读族复判整串，`powershell` 不在只读族 ⇒ **deny**
 *   同一语义的命令走 `powershell` 工具可执行、走 `bash` 被硬拒。
 *
 * 修法：仅当整条命令**只有**这一条语句时，把结论委托给 PowerShell 链；多段形态保持原 deny。
 */
import { describe, expect, it } from 'bun:test';

import { BashSecurityAnalyzer } from '@openliri/infra/security/BashSecurityAnalyzer';
import { checkAstAndAnalyzer } from '@openliri/tool-runtime/bash/bashSecurityGate';
import { isSinglePowerShellWrapperCommand } from '@openliri/tool-runtime/bash/powerShellWrapper';
import { isDelegatedPowerShellCommand } from '@openliri/tool-runtime/bash/powerShellWrapper';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';

const SINGLE =
  'powershell -Command "Get-ChildItem C:\\ -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name"';

/**
 * FIX-15 回归（2026-11-21，真机 `session_mwpj4amge75a67ec4f` seq 3241）：
 * 只读 PowerShell 包裹**不含 shell 操作符** ⇒ 旧实现落「未知命令 ⇒ ask」，
 * 与内层 PowerShell 链的 allow 自相矛盾。委托必须优先于失败原因判定。
 */
const READ_ONLY_NO_OPERATOR =
  'powershell -Command "(Get-Item \'C:\\\\tmp\\\\x.md\').Length"';

const approvalScope: ApprovalScope = {
  platform: process.platform,
  cwd: process.cwd(),
  envDigest: '',
};

const approvalSnapshot: ApprovalSnapshot = {
  originalCommand: SINGLE,
  normalizedCommand: SINGLE,
  rewrites: [],
};

describe('isSinglePowerShellWrapperCommand', () => {
  it('单条包裹（内层管道在引号内）⇒ true', () => {
    expect(isSinglePowerShellWrapperCommand(SINGLE)).toBe(true);
    expect(
      isSinglePowerShellWrapperCommand(
        `pwsh -c "Get-ChildItem . | Select-Object -First 3"`
      )
    ).toBe(true);
  });

  it('语句外还有串联段 ⇒ false（兄弟段未经验证，不得顺带放行）', () => {
    expect(
      isSinglePowerShellWrapperCommand(
        `powershell -Command "Get-ChildItem ." && del /f important.txt`
      )
    ).toBe(false);
    expect(
      isSinglePowerShellWrapperCommand(`powershell -Command "1"; whoami`)
    ).toBe(false);
  });

  it('非 PowerShell 包裹 ⇒ false', () => {
    expect(isSinglePowerShellWrapperCommand('dir /b')).toBe(false);
    expect(
      isSinglePowerShellWrapperCommand('echo powershell -Command "x"')
    ).toBe(false);
  });
});

describe('isDelegatedPowerShellCommand：只读 cd 前缀可委托（2026-11-09）', () => {
  const CD_PS = `cd /d "E:\\PY\\Documents\\CODES\\PY_APP\\output\\super-mario-1-1" && powershell -Command "Get-ChildItem -Recurse -File | Select-Object FullName, Length | Format-Table -AutoSize"`;

  it('真机形态：cd 前缀 + 单条包裹 ⇒ 可委托', () => {
    expect(isDelegatedPowerShellCommand(CD_PS)).toBe(true);
    expect(isDelegatedPowerShellCommand(`cd a && cd b && pwsh -c "1"`)).toBe(
      true
    );
    expect(isDelegatedPowerShellCommand(SINGLE)).toBe(true);
  });

  it('cmd 单 `&` 与 `&&` 同义 ⇒ 同形命令委托结论一致（2026-12-07）', () => {
    expect(
      isDelegatedPowerShellCommand(
        `cd /d "E:\\work" & powershell -Command "Get-ChildItem"`
      )
    ).toBe(true);
    expect(
      isDelegatedPowerShellCommand(
        `cd /d "E:\\work" & powershell -Command "Get-ChildItem" & del x`
      )
    ).toBe(false);
  });

  it('前缀含非 cd 命令 / 管道 / 重定向 / 变量 ⇒ 不委托（fail-closed）', () => {
    expect(
      isDelegatedPowerShellCommand(`del /f x && powershell -Command "1"`)
    ).toBe(false);
    expect(isDelegatedPowerShellCommand(`cd a | powershell -Command "1"`)).toBe(
      false
    );
    expect(
      isDelegatedPowerShellCommand(`cd a > out.txt && powershell -Command "1"`)
    ).toBe(false);
    expect(
      isDelegatedPowerShellCommand(`cd %TEMP% && powershell -Command "1"`)
    ).toBe(false);
    // 包裹后仍有兄弟段 ⇒ 不委托
    expect(
      isDelegatedPowerShellCommand(`cd a && powershell -Command "1" && del x`)
    ).toBe(false);
    expect(isDelegatedPowerShellCommand('dir /b')).toBe(false);
  });

  it('分析器：cd 前缀委托后不再判「非只读命令（powershell）」', () => {
    const r = new BashSecurityAnalyzer().analyze(CD_PS, undefined, {
      delegatedSinglePowerShell: true,
    });
    expect(r.behavior).toBe('allow');
    expect(r.matchedPatterns).toContain('powershell-wrapper-delegated');
  });
});

describe('BashSecurityAnalyzer.analyze：委托选项', () => {
  it('不授权委托 ⇒ 维持原 deny（回归保护）', () => {
    const r = new BashSecurityAnalyzer().analyze(SINGLE);
    expect(r.behavior).toBe('deny');
  });

  it('授权委托 ⇒ allow（内层脚本已由 PowerShell 链判定）', () => {
    const r = new BashSecurityAnalyzer().analyze(SINGLE, undefined, {
      delegatedSinglePowerShell: true,
    });
    expect(r.behavior).toBe('allow');
    expect(r.matchedPatterns).toContain('powershell-wrapper-delegated');
  });

  it('无 shell 操作符的只读包裹：委托 ⇒ allow（未知命令分支不得二次否决）', () => {
    const r = new BashSecurityAnalyzer().analyze(
      READ_ONLY_NO_OPERATOR,
      undefined,
      { delegatedSinglePowerShell: true }
    );
    expect(r.behavior).toBe('allow');
    expect(r.matchedPatterns).toContain('powershell-wrapper-delegated');
  });

  it('无 shell 操作符的只读包裹：未委托 ⇒ 仍 ask（不放宽默认口径）', () => {
    const r = new BashSecurityAnalyzer().analyze(READ_ONLY_NO_OPERATOR);
    expect(r.behavior).toBe('ask');
  });
});

describe('checkAstAndAnalyzer：单条 PS 包裹放行、多段仍拦', () => {
  const base = {
    bypassAsk: true,
    approvalScope,
    approvalSnapshot,
    analyzer: new BashSecurityAnalyzer(),
  };

  it('单条且已委托 ⇒ 不拦', () => {
    expect(
      checkAstAndAnalyzer({
        ...base,
        command: SINGLE,
        delegatedSinglePowerShell: true,
      })
    ).toBeNull();
  });

  it('未委托（多段形态的调用方口径）⇒ 仍拦', () => {
    const blocked = checkAstAndAnalyzer({
      ...base,
      command: `powershell -Command "Get-ChildItem ." && del /f important.txt`,
      delegatedSinglePowerShell: false,
    });
    expect(blocked).not.toBeNull();
  });
});
