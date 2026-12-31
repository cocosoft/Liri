/**
 * 工具安全门接线回归（2026-10-19，会话导出排查）。
 *
 * 1. **信任级别透传**：`BashSecurityAnalyzer.analyze(command, trustLevel)` 的信任分级
 *    （development/work 下非危险命令不硬拒）在 `BashTool` 路径上此前恒为 `undefined`
 *    —— `checkAstAndAnalyzer` 只传了 `command` ⇒ 受信任工作区里的 `node --version`
 *    仍被 allowlist 硬拒。本用例钉住"信任级别必须透传到分析器"。
 * 2. **PowerShell allowlist 语句级判定**：原实现取整段脚本第一个 token 做前缀匹配
 *    ⇒ `$f='x'; (Get-Item $f).Length` 与 `(Get-Item x).Length` 被判"不在允许列表"。
 * 3. **`BashSecurityAnalyzer` 可独立导入**：`SecurityIntegration` 的模块级单例曾因
 *    构造期 `new BashSecurityAnalyzer()` 与叶子模块的初始化顺序冲突而抛
 *    `Cannot access 'BashSecurityAnalyzer' before initialization`（TDZ）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

import {
  checkAstAndAnalyzer,
  checkBashDangerousCommand,
  checkInterpreterGuard,
  checkWhitelistAndSandbox,
} from '@openliri/tool-runtime/bash/bashSecurityGate';
import { standardizeCommand } from '@openliri/tool-runtime/bash/commandNormalization';
import { SandboxSecurityChecker } from '@modules/sandbox/SandboxSecurityChecker';
import {
  buildSandboxWriteDeniedResult,
  describePowerShellFailure,
  evaluatePowerShellSecurity,
  explainPowerShellNotAllowed,
  isPowerShellCommandAllowed,
} from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';
import { BashSecurityAnalyzer } from '@openliri/infra/security/BashSecurityAnalyzer';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';

const approvalScope: ApprovalScope = {
  platform: process.platform,
  cwd: process.cwd(),
  envDigest: '',
};

const approvalSnapshot: ApprovalSnapshot = {
  originalCommand: '',
  normalizedCommand: '',
  rewrites: [],
};

describe('checkAstAndAnalyzer：信任级别透传', () => {
  it('把 trustLevel 原样传给分析器', () => {
    const seen: Array<string | undefined> = [];

    const block = checkAstAndAnalyzer({
      command: 'node --version',
      bypassAsk: false,
      approvalScope,
      approvalSnapshot,
      trustLevel: 'development',
      analyzer: {
        analyze: (_command, trustLevel) => {
          seen.push(trustLevel);
          return { behavior: 'allow' };
        },
      },
    });

    expect(seen).toEqual(['development']);
    expect(block).toBeNull();
  });

  /**
   * LRO-D3（2026-10-26）：口径已变 —— 未受信时"未知命令"由 **deny 改 ask**，
   * 且解释器的**版本查询**（`node --version`）本身已进只读白名单。
   * 本用例改用真正"未知"的命令（`git add`）继续钉"信任级别透传"这一原意。
   */
  it('未知命令：未受信 ⇒ ask（可审批），development 信任 ⇒ allow', () => {
    const analyzer = new BashSecurityAnalyzer();

    expect(analyzer.analyze('git add -A').behavior).toBe('ask');
    expect(analyzer.analyze('git add -A', 'development').behavior).toBe(
      'allow'
    );
    // 版本查询在两种信任级别下都不再被拦
    expect(analyzer.analyze('node --version').behavior).not.toBe('deny');
    expect(analyzer.analyze('node --version', 'development').behavior).toBe(
      'allow'
    );
  });
});

describe('硬拦截结果必须带 error（BUG-8，2026-10-19）', () => {
  it('危险命令拦截 ⇒ error / success=false（不再被误记为成功）', () => {
    const block = checkBashDangerousCommand('rm -rf /tmp/x');
    expect(block).not.toBeNull();
    expect(block?.error).toBeTruthy();
    expect(block?.success).toBe(false);
    expect(block?.metadata?.['securityIntercepted']).toBe(true);
  });
});

describe('危险命令判据：token 边界匹配（预存台账批次 A #1）', () => {
  it.each([
    ['echo result', 'result 含 su'],
    ['git add .', 'add 含 dd'],
    ['npm run format-test', 'format-test 含 format'],
    ['node skill.js', 'skill.js 含 kill'],
    // #1844：引号内是 findstr 搜索模式，不是被执行命令
    [
      'git status --porcelain | findstr /b "UU UD DU AA DD AU UA"',
      '引号内 DD 搜索词',
    ],
    ['git status --porcelain | findstr /C:"DD"', '引号内 DD'],
  ])('正常命令不误伤：%s（%s）', (command) => {
    expect(checkBashDangerousCommand(command)).toBeNull();
  });

  it.each([
    ['sudo ls', 'sudo'],
    ['kill 1234', 'kill'],
    ['echo hi; kill 1', 'kill'],
    ['RM -RF /tmp/x', 'rm -rf'],
    ['dd if=/dev/zero of=/dev/sda', 'dd'],
    ['"dd" if=/dev/zero of=/dev/sda', 'dd'],
  ])('危险命令仍拦截：%s', (command, expected) => {
    const block = checkBashDangerousCommand(command);
    expect(block).not.toBeNull();
    expect(block?.success).toBe(false);
    expect(String(block?.metadata?.['matchedCommand']).toLowerCase()).toContain(
      expected
    );
  });
});

// B2-3（2026-10-30，issue #36）：单条 PowerShell 包裹不再被 bash 危险模式误伤
describe('危险模式：单条 PowerShell 包裹只扫引号外文本', () => {
  it('只读脚本里的 `$(...)` 字面量不再判 dangerous_pattern', () => {
    expect(
      checkBashDangerousCommand(
        'powershell -NoProfile -Command "$s=$(Get-Date); $s"'
      )
    ).toBeNull();
  });

  it('多段形态不掩码：兄弟段仍按原文扫描（| sh）', () => {
    expect(
      checkBashDangerousCommand('powershell -Command "Get-Date" | sh')
    ).not.toBeNull();
  });

  it.each(['bash -c "rm -rf /"', 'rm -rf /', 'chmod -R 777 /'])(
    '负向：%s 仍被拦（只收紧不放宽）',
    (command) => {
      expect(checkBashDangerousCommand(command)).not.toBeNull();
    }
  );
});

// B3（2026-10-30，issue #37）：解释器守卫只拦"内联代码"形态
describe('解释器守卫：仅内联代码升级确认', () => {
  const KEY = 'FEATURE_BASH_INTERPRETER_GUARD';
  const prev = process.env[KEY];
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  it('node script.js（文件调用）不升级确认', () => {
    process.env[KEY] = 'true';
    const std = standardizeCommand('node script.js', { isWindows: true });
    expect(
      checkInterpreterGuard({
        std,
        isApproved: false,
        approvalScope,
        approvalSnapshot,
        sessionId: undefined,
      })
    ).toBeNull();
  });

  it('node -e "…"（内联代码）仍升级确认', () => {
    process.env[KEY] = 'true';
    const std = standardizeCommand('node -e "console.log(1)"', {
      isWindows: true,
    });
    const block = checkInterpreterGuard({
      std,
      isApproved: false,
      approvalScope,
      approvalSnapshot,
      sessionId: undefined,
    });
    expect(block?.requireApproval).toBe(true);
  });
});

describe('N-19：沙箱"解释器内联执行"从硬拒改为升级确认', () => {
  const cmd = 'node -e "console.log(1)"';
  const std = standardizeCommand(cmd, { isWindows: true });

  it('未批准 ⇒ 转审批卡（requireApproval），不再是安全失败', () => {
    const r = checkWhitelistAndSandbox(cmd, std, {
      bypassAsk: false,
      approvalScope,
      approvalSnapshot,
    });
    expect(r?.requireApproval).toBe(true);
    expect(r?.metadata?.['reason']).toBe('sandbox_confirmation');
    // N-18：待确认文案也要带可执行替代（文案在 result / approvalReason 里）
    expect(JSON.stringify(r)).toContain('脚本文件');
  });

  it('已批准（命中放行缓存）⇒ 放行（修复前会被沙箱二次校验硬拒）', () => {
    expect(
      checkWhitelistAndSandbox(cmd, std, {
        bypassAsk: true,
        approvalScope,
        approvalSnapshot,
      })
    ).toBeNull();
  });

  it('shell 包裹（bash -c）仍硬拒（结构性风险；直接验沙箱层，绕开基命令白名单）', () => {
    const r = new SandboxSecurityChecker().checkDangerousCommands(
      'bash -c "echo 1"'
    );
    expect(r.allowed).toBe(false);
    expect(r.requiresConfirmation).toBeUndefined();
  });
});

describe('PowerShell allowlist：按语句动词判定', () => {
  it('允许带赋值前缀的只读脚本', () => {
    expect(isPowerShellCommandAllowed("$f='a.md'; (Get-Item $f).Length")).toBe(
      true
    );
  });

  it('允许括号包裹的只读表达式', () => {
    expect(isPowerShellCommandAllowed('(Get-Item a.md).Length')).toBe(true);
  });

  it('拒绝脚本中任意一条非白名单语句', () => {
    expect(isPowerShellCommandAllowed("$f='a.md'; Remove-Item $f")).toBe(false);
    expect(
      isPowerShellCommandAllowed('Get-Content a.md; Set-Content b.md x')
    ).toBe(false);
  });

  it('拒绝括号后的方法调用（fail-closed）', () => {
    expect(isPowerShellCommandAllowed('(Get-Item a.md).Delete()')).toBe(false);
  });

  it('纯赋值语句不构成可执行命令', () => {
    expect(isPowerShellCommandAllowed("$f='a.md'")).toBe(false);
  });

  it('纯赋值/注释的拒绝报文说明变量不跨工具调用保留', () => {
    const why = explainPowerShellNotAllowed("$u=@('https://a','https://b')");
    expect(why?.reason).toContain('不跨工具调用');
  });

  // 2026-10-19 真机回归：`& node …` 的调用运算符此前使动词解析为 null ⇒
  // 整条脚本被误判"不在允许列表" ⇒ 连续 3 轮全失败触发 circuit_breaker。
  it('允许调用运算符 & + 白名单可执行（& node …）', () => {
    expect(
      isPowerShellCommandAllowed(
        "$s='E:\\src'; $out='C:\\out.txt'; & node 'C:\\script.js'"
      )
    ).toBe(true);
    expect(
      isPowerShellCommandAllowed('& "C:\\Program Files\\nodejs\\node.exe" x.js')
    ).toBe(true);
  });

  it('允许目录导航命令（每次调用新进程，无持久副作用）', () => {
    expect(isPowerShellCommandAllowed('cd C:\\tmp; Get-ChildItem')).toBe(true);
    expect(isPowerShellCommandAllowed('Set-Location C:\\tmp')).toBe(true);
  });

  it('拒绝 .ps1 脚本调用与静态方法调用（fail-closed）', () => {
    expect(isPowerShellCommandAllowed("& 'C:\\evil\\node.ps1'")).toBe(false);
    expect(
      isPowerShellCommandAllowed("$x = [System.IO.File]::Delete('a')")
    ).toBe(false);
  });

  it('允许只读正则静态调用（[regex]::Matches / 全限定名）', () => {
    expect(isPowerShellCommandAllowed("[regex]::Matches('a1b2', '\\d+')")).toBe(
      true
    );
    expect(
      isPowerShellCommandAllowed(
        "[System.Text.RegularExpressions.Regex]::IsMatch('abc', '^a')"
      )
    ).toBe(true);
    // 静态白名单不得连带放行文件写
    expect(isPowerShellCommandAllowed("[System.IO.File]::Delete('a')")).toBe(
      false
    );
  });

  // F4（2026-10-27）：拒绝报文必须指向**真实原因**，不能再拿首词背锅
  //（真机实测 83 次都写成「PowerShell 命令 "Select-String" 不在允许列表」）。
  // §12.4 方案 B（2026-10-27 安全评审）：只读字符串方法**放行**（真机 3 例
  // `$_.Line.Substring(…)` 全部因此失败），其余方法仍 fail-closed。
  it('§12.4-B：只读字符串方法放行（Substring/Trim/Split 链）', async () => {
    const { explainPowerShellNotAllowed } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    const command =
      "$f='a.md'; Select-String -Path $f -Pattern x | % { $_.Line.Substring(0,260).Trim() }";
    expect(explainPowerShellNotAllowed(command)).toBeNull();
    expect(isPowerShellCommandAllowed(command)).toBe(true);
    expect(
      isPowerShellCommandAllowed("Get-Content a.md | % { $_.Split(',')[0] }")
    ).toBe(true);
  });

  // 2026-12-01（真机 `session_mx4hs7jtbd31939fa2`）：`$in | ForEach-Object …` 首词是变量
  // ⇒ 旧实现动词为 null ⇒ 被误判「纯赋值/注释」拒绝（模型的只读统计任务因此中止）。
  it('允许「赋值后接只读管道」（$in | ForEach-Object … | Sort-Object | Select-Object）', () => {
    const command =
      `$in=@($input); $in | ForEach-Object { ($_ -split '/')[0] } | ` +
      `Group-Object | Sort-Object Count -Descending | Select-Object -First 25 | ` +
      `ForEach-Object { '{0,-28} {1}' -f $_.Name, $_.Count }`;
    expect(isPowerShellCommandAllowed(command)).toBe(true);
  });

  it('变量开头的管道仍逐段白名单校验（$x | Remove-Item ⇒ 拒）', () => {
    expect(isPowerShellCommandAllowed('$x | Remove-Item -Force')).toBe(false);
  });

  // 2026-12-07（近期会话）：沙箱初始化提示让用户执行 icacls，模型在 powershell 里反复尝试。
  it('icacls 白名单拒绝 ⇒ 明示只能由用户执行', async () => {
    const { explainPowerShellNotAllowed } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    const why = explainPowerShellNotAllowed(
      'icacls "C:\\temp" /setintegritylevel (OI)(CI)Medium'
    );
    expect(why?.reason ?? '').toContain('只能由用户');
  });

  // 2026-12-01（真机 `session_mx4hzi6zec39f9ec16`）：按扩展名分组被整类静态白名单误伤
  it('允许 `[System.IO.Path]` 只读方法；`GetTempFileName` 仍拒', () => {
    expect(
      isPowerShellCommandAllowed(
        "$f='a.ts'; [System.IO.Path]::GetExtension($f)"
      )
    ).toBe(true);
    expect(
      isPowerShellCommandAllowed(
        '$f | Group-Object { [System.IO.Path]::GetFileNameWithoutExtension($_) }'
      )
    ).toBe(true);
    expect(
      isPowerShellCommandAllowed('[System.IO.Path]::GetTempFileName()')
    ).toBe(false);
  });

  it('沙箱写拒绝带 failureKind=sandbox_write_denied；执行失败带 tool_error', () => {
    // 2026-12-01（真机 `session_mx4j0bqj027f79a7d0`）：这两条此前落 `isError=true` 但归因空
    // P0-2（2026-12-08）：命令已执行（退出码 0）的写拒绝与"执行前拦截"分开归因
    expect(buildSandboxWriteDeniedResult('拒绝访问', 1).failureKind).toBe(
      'sandbox_write_denied'
    );
    const src = readFileSync(
      new URL(
        '../../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain("errorCode: 'EXECUTION_FAILED'");
    expect(src).toContain("failureKind: 'tool_error'");
  });

  it('deny 分支带 failureKind=safety_blocked（与 bash 安全门同口径）', () => {
    const src = readFileSync(
      new URL(
        '../../../packages/tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(src).toContain("failureKind: 'safety_blocked' as ToolFailureKind");
  });

  it('§12.4-B：非白名单方法仍拒，且报文**点名**该方法', async () => {
    const { explainPowerShellNotAllowed } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    const cases: Array<[string, string]> = [
      ['(Get-Item a.md).Delete()', 'delete'],
      ["Get-Item a.md | % { $_.MoveTo('b.md') }", 'moveto'],
      // 反射链：`GetType()` 不在白名单 ⇒ 整条拒绝（防 `GetMethod('Delete').Invoke(…)`）
      [
        "(Get-Item a.md).GetType().GetMethod('Delete').Invoke($null, $null)",
        'gettype',
      ],
    ];
    for (const [command, method] of cases) {
      const why = explainPowerShellNotAllowed(command);
      expect(why).not.toBeNull();
      expect(why!.reason).toContain('方法调用');
      expect(why!.reason.toLowerCase()).toContain(method);
      expect(isPowerShellCommandAllowed(command)).toBe(false);
    }
  });

  // 2026-11-13（会话 `session_mwdcivrue74d4838ff`）：`.AddHours(…)` 等 DateTime
  // 纯内存算术被误杀（真机 2 次）⇒ 补进只读方法白名单；有副作用的仍拒绝。
  it('DateTime 纯内存算术放行（AddHours/AddDays），IO 方法仍拒', async () => {
    const { explainPowerShellNotAllowed } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    for (const command of [
      "(Get-Date).AddHours(-8).ToString('yyyy-MM-dd HH:mm')",
      '(Get-Date).AddDays(-1)',
      '(Get-Date).ToUniversalTime()',
    ]) {
      expect(explainPowerShellNotAllowed(command)).toBeNull();
    }
    // 负向对照：同一形态但方法有副作用 ⇒ 仍 fail-closed
    expect(
      explainPowerShellNotAllowed('(Get-Item a.md).Delete()')
    ).not.toBeNull();
  });

  it('F4：动词不在白名单时，报文给出**命中的语句与动词**', async () => {
    const { explainPowerShellNotAllowed } =
      await import('@openliri/tool-runtime/PowerShellTool/PowerShellTool');
    const why = explainPowerShellNotAllowed(
      'Get-Content a.md; Set-Content b.md x'
    );
    expect(why).not.toBeNull();
    expect(why!.verb).toBe('set-content');
    expect(why!.statement).toContain('Set-Content');
    expect(why!.reason).toContain('命令「set-content」不在允许列表');
  });

  it('真机失败脚本通过**完整**安全链（allowlist → analyzer → sandbox）', () => {
    const command =
      "$s='E:\\PY\\Documents\\CODES\\PY_APP\\app\\src'; " +
      "$out='C:\\Users\\csdnc\\Documents\\LiriProjects\\proj_1792339340147_ca7ac3\\01_work\\_ctx_out.txt'; " +
      "& node 'C:\\script.js'";
    expect(evaluatePowerShellSecurity(command).allowed).toBe(true);
  });
});

/**
 * F7b（2026-10-27）：失败报文可诊断性。
 *
 * 真机实测（Liri 报告 P2-1）：失败报文只剩 `pwsh … -EncodedCommand <base64>`，
 * 既看不到脚本也看不到 stderr。此前这段逻辑内联在 `execute` 的 catch 里，
 * **只能等真机失败才能看** ⇒ 抽成纯函数后由本组用例钉住格式。
 */
describe('F7b：PowerShell 失败报文（base64 → 脚本预览 + stderr 末 40 行）', () => {
  const encodedError =
    'Command failed: pwsh -NoProfile -ExecutionPolicy Bypass -EncodedCommand JABmAD0A';

  it('把 -EncodedCommand 的 base64 换成真实脚本预览', () => {
    const detail = describePowerShellFailure(encodedError, '$f = "a.md"');
    expect(detail).not.toContain('JABmAD0A');
    expect(detail).toContain('-Command "<脚本预览: $f = "a.md">"');
  });

  it('脚本预览压缩空白并截断 120 字', () => {
    const longCommand = `Get-Item\n\n   ${'x'.repeat(200)}`;
    const detail = describePowerShellFailure(encodedError, longCommand);
    const preview = detail.match(/-Command "<脚本预览: ([^"]*)>"/)![1];
    expect(preview).not.toContain('\n');
    expect(preview.length).toBe(120);
  });

  it('回填 stderr 末 40 行（60 行输入只留后 40 行）', () => {
    const stderr = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join(
      '\r\n'
    );
    const detail = describePowerShellFailure(encodedError, 'Get-Item x', {
      stderr,
    });
    const tail = detail.split('\n[stderr]\n')[1].split('\n');
    expect(tail).toHaveLength(40);
    expect(tail[0]).toBe('line-21');
    expect(tail[39]).toBe('line-60');
  });

  // P1-4（2026-12-08）：非零退出时 stdout 也是证据（如测试汇总），不得丢
  it('回填 stdout 末 40 行（只有 stdout 时也能看到有效输出）', () => {
    const stdout = Array.from({ length: 60 }, (_, i) => `out-${i + 1}`).join(
      '\n'
    );
    const detail = describePowerShellFailure(encodedError, 'bun test', {
      stdout,
    });
    const tail = detail.split('\n[stdout]\n')[1].split('\n');
    expect(tail).toHaveLength(40);
    expect(tail[0]).toBe('out-21');
    expect(tail[39]).toBe('out-60');
  });

  it('取不到 stderr 时不追加 [stderr] 段（不臆造）', () => {
    expect(
      describePowerShellFailure(encodedError, 'Get-Item x', {})
    ).not.toContain('[stderr]');
    expect(
      describePowerShellFailure(encodedError, 'Get-Item x', { stderr: '   ' })
    ).not.toContain('[stderr]');
  });

  it('报文不含 -EncodedCommand 时保留原文并追加 stderr', () => {
    const detail = describePowerShellFailure(
      'Command failed: 权限不足',
      'Get-Item x',
      {
        stderr: 'Access is denied.',
      }
    );
    expect(detail.startsWith('Command failed: 权限不足')).toBe(true);
    expect(detail).toContain('[stderr]\nAccess is denied.');
  });
});

/**
 * FIX-3/4（2026-10-27）：真实会话 `session_mvq91mtme1e76c5808` 的误杀面。
 *
 * 该会话 07:07 重启后仍有 105 条 PS 拒绝，按原因排序：
 * 静态调用 19 / `&` 6 / `.ContainsKey|.GetEnumerator` 6 / `foreach` 2 / `>` 3。
 * 本组只钉**可安全放宽**的那部分（纯内存调用 + 键值行），危险静态调用仍须拒绝。
 */
describe('FIX-3/4：PS 方法/静态调用与键值行的白名单边界', () => {
  it('只读静态类型放行（[math] / [datetime]）', () => {
    expect(isPowerShellCommandAllowed('[math]::Round(1.5)')).toBe(true);
    expect(
      isPowerShellCommandAllowed(
        "[datetime]::ParseExact('2026-10-27', 'yyyy-MM-dd', $null)"
      )
    ).toBe(true);
    expect(isPowerShellCommandAllowed('[System.Math]::Floor(1.9)')).toBe(true);
  });

  it('写操作静态类型仍拒，且报文点名类型', () => {
    const why = explainPowerShellNotAllowed("[System.IO.File]::Delete('a')");
    expect(why).not.toBeNull();
    expect(why!.reason).toContain('System.IO.File');
    expect(why!.reason).toContain('只读类型白名单');
  });

  it('纯内存集合方法放行（ContainsKey / GetEnumerator）', () => {
    expect(isPowerShellCommandAllowed("$h = @{}; $h.ContainsKey('x')")).toBe(
      true
    );
    expect(isPowerShellCommandAllowed('$e = @{}; $e.GetEnumerator()')).toBe(
      true
    );
  });

  it('FIX-3：哈希表键值行不再被当命令（旧行为会报「命令「errors」不在允许列表」）', () => {
    const why = explainPowerShellNotAllowed(
      '$h = @{\n  errors = 0\n  isError = $true\n}'
    );
    // 纯赋值/键值脚本 ⇒ 零动词拒绝，但**不得**把 errors / isError 当命令
    expect(why!.reason).not.toContain('errors');
    expect(why!.reason).not.toContain('iserror');
  });

  it('FIX-3：控制流关键字给可执行的改写建议（不再伪装成"不在允许列表"）', () => {
    const why = explainPowerShellNotAllowed(
      'foreach ($p in $pat) { Remove-Item $p }'
    );
    expect(why).not.toBeNull();
    expect(why!.reason).toContain('控制流「foreach」');
    expect(why!.reason).toContain('Where-Object');
  });

  it('FIX-6：拒绝报文附**允许摘要**（模型一次即可自纠）', () => {
    const verbWhy = explainPowerShellNotAllowed('Invoke-Mystery -X 1');
    expect(verbWhy).not.toBeNull();
    expect(verbWhy!.reason).toContain('允许的常用族');
    expect(verbWhy!.reason).toContain('Get-/Test-/Select-');
    // 2026-12-05：写文件类命令（Set-Content）被拒时应指向 file_write
    expect(verbWhy!.reason).toContain('file_write');

    const methodWhy = explainPowerShellNotAllowed(
      '$x = (Get-Item a).OpenText()'
    );
    expect(methodWhy).not.toBeNull();
    expect(methodWhy!.reason).toContain('ContainsKey/GetEnumerator');
  });

  // P0（2026-11-03，cwd 方案 §六.1）：每个拒绝分支都必须附**自身过白名单**的
  // 「等价单条写法」—— 真机实测模型反复重试同一被拒形态（信息熵黑洞）。
  it('P0：所有拒绝分支统一给「等价单条写法」（且示例自身过白名单）', () => {
    // ① 方法调用
    const methodWhy = explainPowerShellNotAllowed(
      '$x = (Get-Item a).OpenText()'
    );
    expect(methodWhy!.reason).toContain('等价单条写法');
    expect(methodWhy!.reason).toContain('Select-String');

    // ② 静态调用
    const staticWhy = explainPowerShellNotAllowed(
      '[System.IO.File]::ReadAllText("a.txt")'
    );
    expect(staticWhy).not.toBeNull();
    expect(staticWhy!.reason).toContain('等价单条写法');
    expect(staticWhy!.reason).toContain('Get-Content');

    // ③ 纯赋值
    const assignWhy = explainPowerShellNotAllowed("$x = 'abc'");
    expect(assignWhy).not.toBeNull();
    expect(assignWhy!.reason).toContain('等价单条写法');

    // ④ 控制流：循环族给管道投影；条件族给「判断留给模型」；try/catch 给直跑
    const loopWhy = explainPowerShellNotAllowed(
      'foreach ($p in $pat) { Remove-Item $p }'
    );
    expect(loopWhy!.reason).toContain('Where-Object');
    expect(loopWhy!.reason).toMatch(/node\/python|只读 foreach/);

    const ifWhy = explainPowerShellNotAllowed(
      'if (Test-Path a) { Get-Item a }'
    );
    expect(ifWhy!.reason).toContain('Where-Object');
    expect(ifWhy!.reason).toMatch(/node\/python|只读 foreach/);

    // try/catch 已在 2026-12-15 支持（块内语句逐条校验）；不支持的子表达式仍回退控制流拒绝，
    // 此时仍必须附「等价单条写法」提示。
    const tryWhy = explainPowerShellNotAllowed(
      'try { Get-Item a } catch { "$(Remove-Item x)" }'
    );
    expect(tryWhy!.reason).toContain('Where-Object');
    expect(tryWhy!.reason).toMatch(/node\/python|只读 foreach/);

    // ⑤ 白名单未命中
    const verbWhy = explainPowerShellNotAllowed('Invoke-Mystery -X 1');
    expect(verbWhy!.reason).toContain('等价单条写法');
  });

  // G3（2026-11-03，真机 seq 1420）：引号开头的**格式化表达式**曾被解析成
  // 「命令「{0} | {1}」不在允许列表」—— 把字符串内容当命令名，模型无法自纠。
  it('G3：只读格式化表达式放行；重定向/管道/命令替换/裸字符串仍拦', () => {
    // 放行：引号字符串 + `-f`，引号内的 `|` 不算管道
    expect(explainPowerShellNotAllowed("'{0} | {1}' -f $a,$b")).toBeNull();
    expect(explainPowerShellNotAllowed("'{0}' -f $a")).toBeNull();

    // 反向（不得因本修复放宽写文件/命令执行面）
    expect(explainPowerShellNotAllowed("'{0}' -f $a > out.txt")).not.toBeNull();
    expect(
      explainPowerShellNotAllowed("'{0}' -f $a | Out-File out.txt")
    ).not.toBeNull();
    expect(explainPowerShellNotAllowed('"$(Remove-Item x)"')).not.toBeNull();
    expect(explainPowerShellNotAllowed("'abc'")).not.toBeNull();
  });

  it('G3：调用运算符 `&` 仍取被调用程序名（零回归）', () => {
    expect(
      explainPowerShellNotAllowed("& 'C:\\Program Files\\nodejs\\node.exe' -v")
    ).toBeNull();
    expect(explainPowerShellNotAllowed('& node -v')).toBeNull();
    // `&` 后接格式化字符串 ⇒ 动词仍是该字符串 ⇒ 仍拒（不因 G3 放宽调用面）
    expect(explainPowerShellNotAllowed("& '{0}' -f $a")).not.toBeNull();
  });

  // G4（2026-11-03，真机 seq 1519）：`Join-Path` 是纯只读路径拼接，无 I/O 副作用。
  it('G4：Join-Path 已加入白名单（位置/命名参数两种写法）', () => {
    expect(explainPowerShellNotAllowed("Join-Path $x 'y'")).toBeNull();
    expect(
      explainPowerShellNotAllowed('Join-Path -Path a -ChildPath b')
    ).toBeNull();
  });
});

/**
 * 2026-12-15（会话 `session_mxof4d8dda8faa1a8f`，P1-6）：
 * try/catch 块解析 + 引号感知 + 门禁求值顺序（分析与白名单不再互相短路）。
 */
describe('P1-6：try/catch 块解析与门禁求值顺序', () => {
  const moveInTry =
    '$src = "E:\\\\work\\\\a.docx"; $dst = Join-Path $env:TEMP "x.docx"; ' +
    'try { Move-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop; "MOVED OK -> $dst" } ' +
    'catch { "MOVE FAILED: $($_.Exception.Message)" }';

  it('try/catch 内层均为白名单动词 ⇒ 放行（含 catch 内 $($_.Exception.Message)）', () => {
    expect(explainPowerShellNotAllowed(moveInTry)).toBeNull();
    expect(isPowerShellCommandAllowed(moveInTry)).toBe(true);
  });

  it('try { Get-Item a } catch { } ⇒ 放行（旧行为整段拒绝）', () => {
    expect(
      explainPowerShellNotAllowed('try { Get-Item a } catch { }')
    ).toBeNull();
  });

  it('try/catch 内层含非白名单动词 ⇒ 拒绝并点名该动词（不是笼统 try）', () => {
    const why = explainPowerShellNotAllowed(
      'try { Invoke-Mystery -X 1 } catch { }'
    );
    expect(why).not.toBeNull();
    expect(why!.verb).toBe('invoke-mystery');
    expect(why!.reason).toContain('invoke-mystery');
  });

  it('try/catch 内层含不支持的控制流 / 子表达式 ⇒ 回退 fail-closed', () => {
    expect(
      explainPowerShellNotAllowed(
        'try { foreach ($p in $x) { Remove-Item $p } } catch { }'
      )
    ).not.toBeNull();
    expect(
      explainPowerShellNotAllowed(
        'try { Get-Item a } catch { "$(Remove-Item x)" }'
      )
    ).not.toBeNull();
  });

  it('引号内纯字面量（如 python -c 的 .write(...)）不再触发 PowerShell 方法白名单误杀', () => {
    const cmd =
      "python -c \"import os; p=r'x.txt'; open(p,'w').write('x'); os.remove(p); print('OK')\"";
    expect(explainPowerShellNotAllowed(cmd)).toBeNull();
    expect(isPowerShellCommandAllowed(cmd)).toBe(true);
    // 负向：引号外的真实 PowerShell 危险方法仍拒绝（不扩大安全面）
    expect(
      explainPowerShellNotAllowed('(Get-Item a.md).Delete()')
    ).not.toBeNull();
  });

  it('引号内含 $() 的字符串保留扫描：真实子表达式里的危险方法仍拒', () => {
    expect(
      explainPowerShellNotAllowed('Write-Output "$((Get-Item a.md).Delete())"')
    ).not.toBeNull();
    // 纯字面量文本（不含 $()）不再误杀
    expect(
      explainPowerShellNotAllowed('Write-Output "(Get-Item a.md).Delete()"')
    ).toBeNull();
  });

  it('门禁顺序：同形 try/catch 不因分析器 ask 而让白名单被跳过', () => {
    // Remove-Item 触发分析器 ask；try 语法若未被解析会走白名单硬拒（旧分叉点）。
    // 现在 try 内的内层语句被逐条校验：Remove-Item 属可审批族（保留 ask 通道），
    // 而「Remove-Item + 未知动词」必须被白名单硬拒（不得被 ask/sandboxCoversAsk 绕过）。
    const removeOnly = evaluatePowerShellSecurity(
      'try { Remove-Item C:\\tmp\\x -Force } catch { }'
    );
    expect(removeOnly.behavior).not.toBe('allow');

    const sneaky = evaluatePowerShellSecurity(
      'Remove-Item C:\\tmp\\x -Force; try { Invoke-Mystery -X 1 } catch { }'
    );
    expect(sneaky.allowed).toBe(false);
    expect(sneaky.behavior).toBe('deny');
    expect(sneaky.message).toContain('不在允许列表');

    // 语法类硬拒（方法调用）同样不得因分析器 ask 被短路
    const methodWithAsk = evaluatePowerShellSecurity(
      'Remove-Item C:\\tmp\\x -Force; (Get-Item a.md).Delete()'
    );
    expect(methodWithAsk.behavior).toBe('deny');
    expect(methodWithAsk.message).toContain('方法调用');
  });
});
