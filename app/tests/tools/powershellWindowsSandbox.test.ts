/**
 * PowerShell 工具的 Windows 写隔离接入（方案 §10.5 遗留项）
 *
 * 覆盖：
 *  ① 门控判据与 bash 同口径（仅 win32 + `enabled` + `bashEnabled`）；
 *  ② 调用构建（`-EncodedCommand` 可还原、`commandLine` 与原 `exec` 形态一致）；
 *  ③ 沙箱路径的成功 / helper 缺失 / 授权失败 / helper 自身失败（126）四类结果。
 *
 * 全部用注入的 `run` / `runIcacls`，**不碰真实 ACL**、不真起 helper。
 */
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveWindowsSandboxTempDir } from '@openliri/tool-runtime/shell/windowsShellSandbox';
import { resolvePowerShellExecutable } from '@openliri/tool-runtime/shell/powerShellExecutable';
import {
  buildPowerShellInvocation,
  isSandboxWriteDeniedError,
  normalizeExecFailure,
  resolvePowerShellFailClosed,
  runPowerShellInWindowsSandbox,
  classifyPowerShellWriteDenial,
  shouldSandboxPowerShell,
  type PowerShellRunInput,
} from '@openliri/tool-runtime/PowerShellTool/powershellWindowsSandbox';
import {
  isWindowsAccessDenied,
  resetWindowsBashGrantsForTest,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';
import type {
  IcaclsResult,
  IcaclsRunner,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';
import type { WinSandboxRunInput, WinSandboxRunResult } from '@modules/sandbox';
import { PowerShellTool } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';
import {
  buildPowerShellSandboxRefusalResult,
  resolvePowerShellFailureKind,
} from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

const workDir = mkdtempSync(join(tmpdir(), 'pwsh-win-sandbox-'));

/**
 * 假的 icacls：维护「目录 → 显式标签」，让 2026-12-06 新增的授权回读
 * （`grantOne` 设置后必须读到 Low）在夹具里成立。
 */
function okIcacls(): IcaclsRunner {
  const levels = new Map<string, string>();
  return async (args): Promise<IcaclsResult> => {
    const [dir, op, arg] = args;
    if (op === '/setintegritylevel' && arg) {
      levels.set(dir, arg.replace('(OI)(CI)', ''));
      return { ok: true, stdout: '', stderr: '' };
    }
    if (op === '/remove:g') {
      levels.delete(dir);
      return { ok: true, stdout: '', stderr: '' };
    }
    const level = levels.get(dir);
    return {
      ok: true,
      stdout: level
        ? `${dir} Mandatory Label\\${level} Mandatory Level:(OI)(CI)(NW)`
        : `${dir} NT AUTHORITY\\SYSTEM:(I)(F)`,
      stderr: '',
    };
  };
}

function sandboxRunResult(
  patch: Partial<WinSandboxRunResult> = {}
): WinSandboxRunResult {
  return {
    stdout: 'ok-output',
    stderr: '',
    exitCode: 0,
    timedOut: false,
    helperFailed: false,
    ...patch,
  };
}

function makeInput(
  env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows' }
): PowerShellRunInput {
  return {
    invocation: buildPowerShellInvocation(
      'Get-ChildItem .',
      'Bypass',
      undefined,
      undefined,
      {
        program: 'pwsh',
      }
    ),
    cwd: workDir,
    timeoutMs: 5000,
    env,
  };
}

const baseDeps = {
  journalPath: join(workDir, 'grants.json'),
  pathExists: () => true,
  resolveUserSid: async () => 'S-1-5-21-0-0-0-1001',
  runIcacls: okIcacls(),
};

beforeEach(() => {
  resetWindowsBashGrantsForTest();
});

afterAll(() => {
  resetWindowsBashGrantsForTest();
  rmSync(workDir, { recursive: true, force: true });
});

describe('shouldSandboxPowerShell（门控判据）', () => {
  test('仅 Windows + 总开关 + bashEnabled 同时开启才走沙箱', () => {
    expect(
      shouldSandboxPowerShell({
        platform: 'win32',
        enabled: true,
        bashEnabled: true,
      })
    ).toBe(true);
  });

  test('非 Windows / 总开关关闭 / bashEnabled 关闭 ⇒ 维持原 exec', () => {
    const cases: Array<Parameters<typeof shouldSandboxPowerShell>[0]> = [
      { platform: 'linux', enabled: true, bashEnabled: true },
      { platform: 'win32', enabled: false, bashEnabled: true },
      { platform: 'win32', enabled: true, bashEnabled: false },
    ];
    for (const gate of cases) {
      expect(shouldSandboxPowerShell(gate)).toBe(false);
    }
  });

  // 2026-11-26（用户裁定，与 bash 的 `required` 档同口径）：非只读命令强制写隔离
  test('required（非只读命令）⇒ 忽略 bashEnabled，仍走写隔离', () => {
    expect(
      shouldSandboxPowerShell({
        platform: 'win32',
        enabled: true,
        bashEnabled: false,
        required: true,
      })
    ).toBe(true);
  });

  test('required 也不越过总开关 / 平台约束（⇒ 降级 plain 并告警）', () => {
    expect(
      shouldSandboxPowerShell({
        platform: 'win32',
        enabled: false,
        bashEnabled: false,
        required: true,
      })
    ).toBe(false);
    expect(
      shouldSandboxPowerShell({
        platform: 'linux',
        enabled: true,
        bashEnabled: true,
        required: true,
      })
    ).toBe(false);
  });

  // 2026-12-07（N1）：只读命令零写入 ⇒ 即使 bashEnabled 开启也不进写隔离。
  test('显式只读（required=false）⇒ 即使 bashEnabled 开启也不走写隔离', () => {
    expect(
      shouldSandboxPowerShell({
        platform: 'win32',
        enabled: true,
        bashEnabled: true,
        required: false,
      })
    ).toBe(false);
  });
});

describe('buildPowerShellInvocation', () => {
  test('EncodedCommand 可还原原脚本，命令行与原实现逐字一致', () => {
    const invocation = buildPowerShellInvocation(
      'Get-ChildItem "C:\\a b"',
      'Bypass',
      undefined,
      undefined,
      { program: 'pwsh' }
    );

    expect(invocation.program).toBe('pwsh');
    const encodedIndex = invocation.args.indexOf('-EncodedCommand');
    expect(encodedIndex).toBeGreaterThan(0);
    const decoded = Buffer.from(
      invocation.args[encodedIndex + 1],
      'base64'
    ).toString('utf16le');
    expect(decoded).toBe('Get-ChildItem "C:\\a b"');
    expect(invocation.commandLine).toBe(`pwsh ${invocation.args.join(' ')}`);
    expect(
      invocation.commandLine.startsWith(
        'pwsh -NoProfile -ExecutionPolicy Bypass -EncodedCommand '
      )
    ).toBe(true);
  });

  test('depth / exclude 追加在脚本尾部（与旧实现同序）', () => {
    const invocation = buildPowerShellInvocation(
      'Get-ChildItem',
      'Bypass',
      5,
      "a'b"
    );
    const encodedIndex = invocation.args.indexOf('-EncodedCommand');
    const decoded = Buffer.from(
      invocation.args[encodedIndex + 1],
      'base64'
    ).toString('utf16le');
    expect(decoded).toBe(
      "Get-ChildItem | Select-Object -First 5 | Select-String -NotMatch -SimpleMatch 'a''b'"
    );
  });
});

describe('resolvePowerShellExecutable（pwsh → powershell.exe 回退）', () => {
  test('Windows PATH 中存在 pwsh ⇒ 使用 pwsh', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwsh-exe-'));
    try {
      const candidate = join(dir, 'pwsh.exe');
      writeFileSync(candidate, '');
      expect(
        resolvePowerShellExecutable({
          env: { PATH: dir },
          platform: 'win32',
        })
      ).toBe(candidate);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Windows PATH 无 pwsh 且无内置 powershell ⇒ 回落到 powershell.exe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pwsh-exe-fallback-'));
    try {
      expect(
        resolvePowerShellExecutable({
          env: { PATH: dir, SystemRoot: dir },
          platform: 'win32',
        })
      ).toBe('powershell.exe');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('normalizeExecFailure（2026-12-01 超时误报）', () => {
  test('exec 超时（killed + SIGTERM、报文无 timeout 字样）⇒ 归一为 ETIMEDOUT', () => {
    // 真机取证（`session_mx4j0bqj027f79a7d0`）：Bun 的 exec 超时只给
    // `Command failed: pwsh …`，code=null、stderr='' ⇒ 上游 isTimeout 判不出
    const failure = normalizeExecFailure(
      {
        message: 'Command failed: pwsh -NoProfile -EncodedCommand AAAA',
        killed: true,
        signal: 'SIGTERM',
        code: null,
        stdout: '',
        stderr: '',
      },
      60000
    );
    expect(failure.message).toBe('Command timed out after 60000ms (ETIMEDOUT)');
  });

  test('普通非 0 退出 ⇒ 保持原文，Buffer 形态的 stderr 不丢', () => {
    const failure = normalizeExecFailure(
      Object.assign(new Error('Command failed: pwsh …'), {
        code: 1,
        stdout: Buffer.from('Count\n-----\n    0'),
        stderr: Buffer.from('Get-ChildItem : 找不到路径…'),
      }),
      60000
    );
    expect(failure.message).toBe('Command failed: pwsh …');
    expect(failure.stdout).toContain('Count');
    expect(failure.stderr).toContain('找不到路径');
  });

  test('非 Error 抛出物（字符串）也能给出报文', () => {
    const failure = normalizeExecFailure('boom', 1000);
    expect(failure.message).toBe('boom');
    expect(failure.stderr).toBe('');
  });
});

describe('resolvePowerShellFailClosed（2026-11-26 fail-closed）', () => {
  test('配置 failClosed=true ⇒ 拒绝', () => {
    expect(resolvePowerShellFailClosed({ failClosed: true })).toBe(true);
  });

  test('卡已因"写隔离可证"免掉（approvalSkipped）⇒ 即使 failClosed=false 也必须拒绝', () => {
    expect(
      resolvePowerShellFailClosed({ failClosed: false, approvalSkipped: true })
    ).toBe(true);
  });

  test('未免审批 + failClosed=false ⇒ 维持降级语义（不拒绝）', () => {
    expect(resolvePowerShellFailClosed({ failClosed: false })).toBe(false);
  });
});

describe('写隔离拒绝的真实报文形态', () => {
  test('PowerShell 的「Access to the path … is denied」也算写拒绝（与 cmd 的措辞不同）', () => {
    // 真机取证（2026-11-07）：pwsh 写 ~/.pyapp/data 被 MIC 拒绝时，
    // stderr 是 CLIXML，正文为 `New-Item: Access to the path '…' is denied.`
    expect(
      isWindowsAccessDenied(
        "New-Item: Access to the path 'C:\\Users\\x\\.pyapp\\data\\a.txt' is denied."
      )
    ).toBe(true);
    expect(isWindowsAccessDenied('Access is denied.')).toBe(true);
    expect(isWindowsAccessDenied('New-Item : 已创建文件')).toBe(false);
  });
});

describe('runPowerShellInWindowsSandbox', () => {
  test('helper 可用 ⇒ 以 pwsh 起 sandbox-run，TEMP 指向受管临时目录', async () => {
    const runs: WinSandboxRunInput[] = [];
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput({
        PATH: 'C:\\Windows',
        TEMP: 'C:\\Users\\x\\AppData\\Local\\Temp',
      }),
      { failClosed: false, extraWritablePaths: [] },
      {
        ...baseDeps,
        detect: () => ({ available: true }),
        run: async (input) => {
          runs.push(input);
          return sandboxRunResult();
        },
      }
    );

    expect(attempt.kind).toBe('sandboxed');
    expect(runs).toHaveLength(1);
    expect(runs[0].program).toBe('pwsh');
    expect(runs[0].args).toContain('-EncodedCommand');
    // 系统 %TEMP% 不打标签且共享根递归传播慢 ⇒ 子进程 TEMP 指向本次运行专用叶子目录
    expect(runs[0].env?.TEMP).toBe(resolveWindowsSandboxTempDir());
    expect(runs[0].env?.TMP).toBe(resolveWindowsSandboxTempDir());
    expect(runs[0].env?.TMPDIR).toBe(resolveWindowsSandboxTempDir());
  });

  // 2026-12-15（P0-5）：命令/脚本推导的工作区写目标必须进入 writableDirs（否则既有子目录/文件仍是 Medium）
  test('writeTargetDirs 进入 writableDirs（请求授权清单包含命令推导目标）', async () => {
    const calls: string[][] = [];
    const targetFile = join(workDir, 'victim.txt');
    const targetDir = join(workDir, 'output');
    const attempt = await runPowerShellInWindowsSandbox(
      { ...makeInput(), writeTargetDirs: [targetDir, targetFile] },
      { failClosed: false, extraWritablePaths: [] },
      {
        ...baseDeps,
        runIcacls: async (args) => {
          calls.push(args);
          return baseDeps.runIcacls(args);
        },
        detect: () => ({ available: true }),
        run: async () => sandboxRunResult(),
      }
    );
    expect(attempt.kind).toBe('sandboxed');
    const setTargets = calls
      .filter((args) => args[1] === '/setintegritylevel')
      .map((args) => args[0]);
    expect(setTargets).toContain(targetDir);
    expect(setTargets).toContain(targetFile);
  });

  // 2026-11-28（11-26 盘点 §7.10）：退出码为 0 但写被沙箱拒绝（`| Out-Null; "ok"` 形态）
  test('退出码为 0 + stderr 拒绝访问 ⇒ 归因写拒绝（仅非只读命令）', () => {
    expect(
      classifyPowerShellWriteDenial({
        sandboxRequired: true,
        exitCode: 0,
        stderr: 'New-Item : Access is denied.',
      })
    ).toBe('write');
    // 只读命令不据此改判（Windows 普通权限报错会被误伤）
    expect(
      classifyPowerShellWriteDenial({
        sandboxRequired: false,
        exitCode: 0,
        stderr: 'Access is denied.',
      })
    ).toBeUndefined();
    // 非 0 退出走既有抛错分支
    expect(
      classifyPowerShellWriteDenial({
        sandboxRequired: true,
        exitCode: 1,
        stderr: 'Access is denied.',
      })
    ).toBeUndefined();
  });

  // 2026-12-06（近期会话复查）：结构化标记仅供 failureKind 判定，不解析文案
  test('isSandboxWriteDeniedError：仅认结构化标记', () => {
    const marked = Object.assign(new Error('boom'), { sandboxDenied: 'write' });
    expect(isSandboxWriteDeniedError(marked)).toBe(true);
    expect(isSandboxWriteDeniedError(new Error('boom'))).toBe(false);
    expect(isSandboxWriteDeniedError(null)).toBe(false);
    expect(isSandboxWriteDeniedError('［sandbox_denied: write］')).toBe(false);
  });

  test('helper 缺失 + failClosed=false ⇒ 降级 plain', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: false, extraWritablePaths: [] },
      { ...baseDeps, detect: () => ({ available: false, reason: 'no helper' }) }
    );
    expect(attempt.kind).toBe('plain');
  });

  test('helper 缺失 + failClosed=true ⇒ 拒绝且可归因 init', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: true, extraWritablePaths: [] },
      { ...baseDeps, detect: () => ({ available: false, reason: 'no helper' }) }
    );
    expect(attempt.kind).toBe('refused');
    if (attempt.kind === 'refused') {
      expect(attempt.reason).toBe('helper-unavailable');
      expect(attempt.errorCode).toBe('SANDBOX_UNAVAILABLE');
      expect(attempt.message).toContain('［sandbox_denied: init］');
      expect(attempt.message).toContain('no helper');
    }
  });

  test('完整性标签为 Low ⇒ refused.reason=integrity-blocked（不再混入 helper 不可用）', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: true, extraWritablePaths: [] },
      {
        ...baseDeps,
        detect: () => ({ available: true }),
        runIcacls: async (args) => {
          const [dir, op] = args;
          if (
            op === undefined &&
            dir &&
            dir.replace(/\\$/, '').toLowerCase() ===
              workDir.replace(/\\$/, '').toLowerCase()
          ) {
            return {
              ok: true,
              stdout: `${dir} Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)`,
              stderr: '',
            };
          }
          return baseDeps.runIcacls(args);
        },
        run: async () => sandboxRunResult(),
      }
    );
    expect(attempt.kind).toBe('refused');
    if (attempt.kind === 'refused') {
      expect(attempt.reason).toBe('integrity-blocked');
      expect(attempt.errorCode).toBe('G1A_WIN_INTEGRITY_BLOCKED');
    }
  });

  test('resolvePowerShellFailureKind：检查/测试类非零退出与 sandbox 拦截分类', () => {
    expect(
      resolvePowerShellFailureKind({
        command: 'bun run typecheck 2>&1 | Select-Object -Last 40',
        exitCode: 1,
        isTimeout: false,
        sandboxInitDenied: false,
        sandboxWriteDenied: false,
      })
    ).toBe('expected_nonzero_exit');
    expect(
      resolvePowerShellFailureKind({
        command: 'Write-Output ok',
        exitCode: 1,
        isTimeout: false,
        sandboxInitDenied: false,
        sandboxWriteDenied: false,
      })
    ).toBe('tool_error');
    expect(
      resolvePowerShellFailureKind({
        command: 'bun run typecheck',
        exitCode: 1,
        isTimeout: true,
        sandboxInitDenied: false,
        sandboxWriteDenied: false,
      })
    ).toBe('tool_error');
    expect(
      resolvePowerShellFailureKind({
        command: 'bun run typecheck',
        exitCode: 1,
        isTimeout: false,
        sandboxInitDenied: true,
        sandboxWriteDenied: false,
      })
    ).toBe('safety_blocked');
    expect(
      resolvePowerShellFailureKind({
        command: 'bun run typecheck',
        exitCode: 1,
        isTimeout: false,
        sandboxInitDenied: false,
        sandboxWriteDenied: true,
      })
    ).toBe('sandbox_write_denied');
  });

  test('buildPowerShellSandboxRefusalResult：完整性拦截 → sandbox_integrity_blocked，helper 缺失 → env_unavailable', () => {
    const integrity = buildPowerShellSandboxRefusalResult(
      {
        kind: 'refused',
        message: 'integrity blocked',
        reason: 'integrity-blocked',
        errorCode: 'G1A_WIN_INTEGRITY_BLOCKED',
      },
      5
    );
    expect(integrity.failureKind).toBe('sandbox_integrity_blocked');
    expect(integrity.metadata?.errorCode).toBe('G1A_WIN_INTEGRITY_BLOCKED');
    expect(
      (integrity.metadata as Record<string, unknown> | undefined)
        ?.securityIntercepted
    ).toBe(true);

    const helperMissing = buildPowerShellSandboxRefusalResult(
      {
        kind: 'refused',
        message: 'no helper',
        reason: 'helper-unavailable',
        errorCode: 'SANDBOX_UNAVAILABLE',
      },
      5
    );
    expect(helperMissing.failureKind).toBe('env_unavailable');
    expect(helperMissing.metadata?.errorCode).toBe('SANDBOX_UNAVAILABLE');
  });

  test('完整性标签授权失败 + failClosed=true ⇒ 拒绝（不执行）', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: true, extraWritablePaths: [] },
      {
        ...baseDeps,
        detect: () => ({ available: true }),
        // 2026-12-06：R-04 扩展后，**读标签**也必须成功（否则会被"无法读取控制面标签"
        // 先按 fail-closed 拦截，测不到本用例要验证的"设置标签失败"分支）。
        runIcacls: async (args) =>
          args[1] === '/setintegritylevel'
            ? { ok: false, stdout: '', stderr: 'Access is denied' }
            : { ok: true, stdout: '', stderr: '' },
        run: async () => sandboxRunResult(),
      }
    );
    expect(attempt.kind).toBe('refused');
    if (attempt.kind === 'refused') {
      expect(attempt.message).toContain('Access is denied');
      expect(attempt.message).toContain('［sandbox_denied: init］');
    }
  });

  test('helper 自身失败（exit 126）+ failClosed=true ⇒ 拒绝（不把 126 当命令失败）', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: true, extraWritablePaths: [] },
      {
        ...baseDeps,
        detect: () => ({ available: true }),
        run: async () =>
          sandboxRunResult({
            exitCode: 126,
            helperFailed: true,
            stderr: 'CreateProcessAsUser failed',
          }),
      }
    );
    expect(attempt.kind).toBe('refused');
    if (attempt.kind === 'refused') {
      expect(attempt.message).toContain('CreateProcessAsUser failed');
    }
  });

  test('helper 找不到目标程序（GetLastError=2）⇒ program-not-found，不再误导重建 helper', async () => {
    const attempt = await runPowerShellInWindowsSandbox(
      makeInput(),
      { failClosed: true, extraWritablePaths: [] },
      {
        ...baseDeps,
        detect: () => ({ available: true }),
        run: async () =>
          sandboxRunResult({
            exitCode: 126,
            helperFailed: true,
            stderr:
              'win-sandbox-run: CreateProcessAsUser failed (low IL token) (GetLastError=2)',
          }),
      }
    );
    expect(attempt.kind).toBe('refused');
    if (attempt.kind === 'refused') {
      expect(attempt.reason).toBe('program-not-found');
      expect(attempt.errorCode).toBe('POWERSHELL_EXECUTABLE_NOT_FOUND');
      expect(attempt.message).toContain('PowerShell 可执行程序不存在');
      expect(attempt.message).not.toContain('build:win-sandbox');
    }
  });
});

describe('PowerShellTool.isReadOnly（2026-12-07 N1）', () => {
  const tool = new PowerShellTool();

  test('shell 风格只读命令进入只读快车道（不再被写隔离连带拒绝）', () => {
    expect(tool.isReadOnly({ command: 'git log --oneline -3' })).toBe(true);
    expect(tool.isReadOnly({ command: 'bun --version' })).toBe(true);
    expect(tool.isReadOnly({ command: 'git status' })).toBe(true);
  });

  test('PowerShell 只读 cmdlet 仍按原清单判定', () => {
    expect(tool.isReadOnly({ command: 'Get-ChildItem' })).toBe(true);
  });

  test('写命令 / 带写开关的只读命令不算只读', () => {
    expect(tool.isReadOnly({ command: 'New-Item test.txt' })).toBe(false);
    expect(tool.isReadOnly({ command: 'git status > out.txt' })).toBe(false);
  });

  /**
   * 2026-12-07（会话复查）：首动词只读不代表整条只读。
   * 此前 `Get-Date | Out-File x` 被判只读 ⇒ 跳过审批与写隔离（沙箱旁路）。
   */
  test('只读首动词 + 写管道段 ⇒ 非只读', () => {
    expect(tool.isReadOnly({ command: 'Get-Date | Out-File out.txt' })).toBe(
      false
    );
    expect(tool.isReadOnly({ command: 'Get-Item a | Remove-Item b' })).toBe(
      false
    );
    expect(
      tool.isReadOnly({ command: 'Get-Content a.txt | Set-Content b.txt' })
    ).toBe(false);
    expect(tool.isReadOnly({ command: 'Get-ChildItem | rm x' })).toBe(false);
  });

  test('纯只读管道仍判只读（不误伤）', () => {
    expect(
      tool.isReadOnly({ command: 'Get-Content a.txt | Select-Object -First 3' })
    ).toBe(true);
    expect(
      tool.isReadOnly({ command: 'Get-ChildItem | Select-String foo' })
    ).toBe(true);
    expect(tool.isReadOnly({ command: 'Get-Item a 2>&1' })).toBe(true);
    expect(
      tool.isReadOnly({
        command: "Invoke-WebRequest -Uri 'https://x' -Method Head",
      })
    ).toBe(true);
    expect(tool.isReadOnly({ command: "$p='a.txt'; Get-Content $p" })).toBe(
      true
    );
  });

  test('后续段非只读 ⇒ 整条非只读', () => {
    expect(tool.isReadOnly({ command: 'Get-Date; node script.js' })).toBe(
      false
    );
    // 点源脚本可执行任意代码（动词提取为 null，不得当作"无命令"跳过）
    expect(tool.isReadOnly({ command: 'Get-Date; . evil.ps1' })).toBe(false);
    // 脚本块可执行代码
    expect(
      tool.isReadOnly({
        command: 'Get-ChildItem | Where-Object { $_.Length -gt 0 }',
      })
    ).toBe(false);
    // 下载落盘
    expect(
      tool.isReadOnly({
        command: "Invoke-WebRequest -Uri 'https://x' -OutFile a.jpg",
      })
    ).toBe(false);
  });
});
