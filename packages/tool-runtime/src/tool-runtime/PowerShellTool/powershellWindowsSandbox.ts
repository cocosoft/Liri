/**
 * PowerShell 工具的 Windows 写隔离接入（2026-11-07，方案 §10.5 遗留项）
 *
 * 与 bash **共用同一套**机制：
 *  - 开关：`sandbox.landlock.bashEnabled`（Windows 上「命令执行写隔离」对 bash / powershell 同开同关）；
 *    ⚠️ 2026-11-26（用户裁定）：**非只读命令**（`sandboxRequired`）**不受该开关约束**，一律走写隔离
 *    —— 与 `bashLandlockExec.decideBashLandlockGate` 的 `required` 档同口径；
 *  - 授权：`bashWindowsSandbox.runWithWindowsWriteIsolation`（临时降完整性标签 + 授权台账 + WO 进程内复用）；
 *  - 执行：`win-sandbox-run.exe`（Low IL + Job Object）；
 *  - 失败语义：`sandbox.landlock.failClosed` 决定「拒绝」还是「降级普通执行」。
 *
 * 为什么需要：`PowerShellTool` 的白名单含 `New-Item` / `Copy-Item` / `Move-Item` / `Out-File`
 * 等**写**动词，而它原先是 `exec('pwsh …')` 直接起进程 ⇒ 打开 bash 写隔离后，powershell 仍能
 * 不受限写盘（沙箱旁路，取证见方案 §10.5）。
 *
 * 只做**写**隔离：读与网络不受限（与 bash 同口径）。
 */
import { mkdirSync } from 'node:fs';
import {
  resolveAttachmentsDir,
  resolveDownloadsDir,
  resolveOutputDir,
} from '@openliri/infra/environment';
import { resolveManagedSessionTempDir } from '../bash/bashLandlockExec';
import { getLogger } from '@openliri/infra/monitoring';
import { readLandlockConfig, recordSandboxViolation } from '@openliri/sandbox';
// 与 bash 同一输出上限（16MB），避免 powershell 侧再写一份常量
import { BASH_EXEC_MAX_BUFFER_BYTES } from '../bash/bashOutputTruncate';
import {
  isWindowsAccessDenied,
  isWriteDeniedWithZeroExit,
  runWithWindowsWriteIsolation,
  type WindowsWriteIsolationDeps,
} from '../bash/bashWindowsSandbox';
import type { WinSandboxRunResult } from '@openliri/sandbox';
import {
  buildWindowsShellSandboxEnv,
  resolveWindowsSandboxTempDir,
} from '../shell/windowsShellSandbox';
import { runShellProcess } from '../shell/shellExecutor';
import { resolvePowerShellExecutable } from '../shell/powerShellExecutable';

const logger = getLogger('tools:PowerShellTool:sandbox');

export interface PowerShellInvocation {
  /** 目标程序（`pwsh`；helper 直接 CreateProcess 它，不经 cmd） */
  program: string;
  args: string[];
  /** 未走沙箱时的完整命令行（与原 `exec('pwsh …')` 逐字一致） */
  commandLine: string;
}

/**
 * 构建 `pwsh` 调用（argv + 未沙箱时的命令行）。
 *
 * 用 `-EncodedCommand` 而不是 `-Command`：`child_process.exec` 在 Windows 上经
 * `cmd.exe /d /s /c` 执行，cmd 与 PowerShell 的引号转义规则不同 ⇒ 含双引号/中文的路径会被解析错。
 * Base64 完全绕过引号层，支持任意 Unicode。
 */
export function buildPowerShellInvocation(
  command: string,
  executionPolicy: string,
  depth?: number,
  exclude?: string,
  options: {
    program?: string;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
  } = {}
): PowerShellInvocation {
  let finalCommand = command;

  // 追加 depth 限制：通过 Select-Object -First 限制输出对象数
  if (depth !== undefined && depth > 0) {
    finalCommand += ` | Select-Object -First ${depth}`;
  }

  // 追加 exclude 过滤：通过 Select-String 排除匹配行
  if (exclude) {
    // 转义单引号防止命令注入
    const escapedExclude = exclude.replace(/'/g, "''");
    finalCommand += ` | Select-String -NotMatch -SimpleMatch '${escapedExclude}'`;
  }

  const encoded = Buffer.from(finalCommand, 'utf16le').toString('base64');
  const args = [
    '-NoProfile',
    '-ExecutionPolicy',
    executionPolicy,
    '-EncodedCommand',
    encoded,
  ];
  const program =
    options.program ??
    resolvePowerShellExecutable({
      ...(options.env ? { env: options.env } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
  return {
    program,
    args,
    commandLine: `${/\s/.test(program) ? `"${program}"` : program} ${args.join(' ')}`,
  };
}

export interface PowerShellRunInput {
  invocation: PowerShellInvocation;
  cwd: string;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * 原始命令文本：仅用于「退出码 0 但 stderr 含拒绝访问」判定的写意图上下文，
   * 不参与执行（执行走 `invocation`）。缺省时保持旧 fail-safe 行为。
   */
  commandIntent?: string;
  /**
   * 2026-11-26（与 bash 同口径）：**非只读命令强制写隔离**，不再受
   * `sandbox.landlock.bashEnabled` 约束（该开关从此只管辖"只读命令"——它们不写盘，本来也不进沙箱）。
   */
  sandboxRequired?: boolean;
  /**
   * 2026-11-26（fail-closed）：审批卡是否已因"沙箱覆盖"免掉（`PowerShellTool.sandboxCoversAsk`）。
   * 为 `true` 时执行期一旦无法施加隔离 ⇒ 拒绝执行（否则就是"已免审批却裸跑"）。
   */
  approvalSkipped?: boolean;
  /**
   * 2026-12-15（P0-5，与 bash 同口径）：从命令/脚本推导出的**工作区内既有写目标目录**。
   * Windows Low IL 下既有子目录标签不随 cwd 继承 ⇒ 需显式列入 writableDirs。
   */
  writeTargetDirs?: string[];
  /** #2813：会话级 temp 叶子目录 */
  sessionId?: string;
  /** 注入真实 icacls / helper（离线用例不需要改真实 ACL） */
  sandboxDeps?: WindowsWriteIsolationDeps;
}

export type PowerShellSandboxRefusalReason =
  | 'integrity-blocked'
  | 'helper-unavailable'
  | 'program-not-found'
  | 'grant-failed';

export type PowerShellSandboxRefusalErrorCode =
  | 'G1A_WIN_INTEGRITY_BLOCKED'
  | 'SANDBOX_UNAVAILABLE'
  | 'POWERSHELL_EXECUTABLE_NOT_FOUND';

export type PowerShellRunResult =
  | {
      kind: 'ok';
      stdout: string;
      stderr: string;
      /**
       * 2026-11-28（11-26 盘点 §7.10）：退出码为 0，但 stderr 命中「拒绝访问」⇒ 写操作
       * 被沙箱拒绝。调用方**必须**按失败归因（与 bash 的 `［sandbox_denied: write］` 同源判据）。
       */
      sandboxDenied?: 'write';
    }
  /** 沙箱开启但不可用且 `failClosed=true` ⇒ 调用方按安全失败返回（不执行） */
  | {
      kind: 'refused';
      message: string;
      /** 结构化拒绝原因（完整性拦截 / helper 不可用 / 授权失败），供上层一致归因 */
      reason: PowerShellSandboxRefusalReason;
      errorCode: PowerShellSandboxRefusalErrorCode;
    };

/**
 * 「退出码为 0 但**写被沙箱拒绝**」的 powershell 侧判定（2026-11-28，11-26 盘点 §7.10）。
 *
 * 判据本身复用 bash 的同源函数 `isWriteDeniedWithZeroExit`（不在本文件复制关键词表）；
 * 本函数只负责固定 `windowsLowIl: true`（能走到这里说明本次确实经 `win-sandbox-run.exe`）。
 */
export function classifyPowerShellWriteDenial(input: {
  sandboxRequired?: boolean;
  exitCode: number | null | undefined;
  stderr: string | undefined;
  /** 原始命令文本（弱证据「拒绝访问」需命令含写意图） */
  command?: string;
}): 'write' | undefined {
  return isWriteDeniedWithZeroExit({
    sandboxRequired: input.sandboxRequired === true,
    exitCode: input.exitCode,
    stderr: input.stderr,
    windowsLowIl: true,
    command: input.command,
  })
    ? 'write'
    : undefined;
}

/**
 * 2026-12-06（近期会话复查）：执行错误是否携带「沙箱写拒绝」结构化标记。
 *
 * 只读错误对象上的标记（由 `executionFailure` 附加），**不解析文案**。
 */
export function isSandboxWriteDeniedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { sandboxDenied?: unknown }).sandboxDenied === 'write'
  );
}

/** 携带 stdout/stderr 的执行错误（让 `PowerShellTool` 的 catch 能回填 stderr 末 40 行） */
function executionFailure(
  message: string,
  streams: { stdout: string; stderr: string },
  opts?: { sandboxDenied?: 'write'; exitCode?: number }
): never {
  const error = new Error(message) as Error & {
    stdout?: string;
    stderr?: string;
    sandboxDenied?: 'write';
    exitCode?: number;
  };
  error.stdout = streams.stdout;
  error.stderr = streams.stderr;
  // 2026-12-06：结构化归因（不解析文案），供调用方写 failureKind
  if (opts?.sandboxDenied) error.sandboxDenied = opts.sandboxDenied;
  if (opts?.exitCode !== undefined) error.exitCode = opts.exitCode;
  throw error;
}

/**
 * `exec` 失败报文归一（纯函数，便于单测）。
 *
 * 2026-12-01（真机 `session_mx4j0bqj027f79a7d0` / `session_mwrf18pu00456e0f2b`）：
 * 只读扫描（`Get-ChildItem -Recurse -Include …`）跑满默认 60s 超时被 `exec` 以 SIGTERM 杀掉，
 * 但 Bun/Node 的 `exec` 超时报文是 `Command failed: <命令行>`（**不含** `timeout`/`ETIMEDOUT`），
 * 且 `code=null`、`stderr=''` ⇒ 上游 `isTimeout` 判不出，只读命令被误报成「普通执行失败」，
 * 模型看到的是 `Command failed: … -Command "<脚本预览>"`（看不到真因）。
 *
 * 这里按 `killed/SIGTERM` 归一为与沙箱路径同形的 `(ETIMEDOUT)` 报文；非超时保持原文，
 * 并把 Buffer 形态的 stdout/stderr 转成字符串（此前 `describePowerShellFailure` 只认 string，
 * Buffer 会被静默丢弃）。
 */
export function normalizeExecFailure(
  error: unknown,
  timeoutMs: number
): { message: string; stdout: string; stderr: string; exitCode?: number } {
  const execError = (error ?? {}) as {
    stdout?: string | Buffer;
    stderr?: string | Buffer;
    killed?: boolean;
    signal?: NodeJS.Signals | null;
    code?: unknown;
  };
  const stdout = streamText(execError.stdout);
  const stderr = streamText(execError.stderr);
  if (
    execError.killed === true ||
    execError.signal === 'SIGTERM' ||
    execError.signal === 'SIGKILL'
  ) {
    return {
      message: `Command timed out after ${timeoutMs}ms (ETIMEDOUT)`,
      stdout,
      stderr,
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    stdout,
    stderr,
    ...(typeof execError.code === 'number' ? { exitCode: execError.code } : {}),
  };
}

function streamText(value: string | Buffer | undefined): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return '';
}

export type PowerShellSandboxAttempt =
  | { kind: 'plain' }
  | {
      kind: 'refused';
      message: string;
      reason: PowerShellSandboxRefusalReason;
      errorCode: PowerShellSandboxRefusalErrorCode;
    }
  | { kind: 'sandboxed'; result: WinSandboxRunResult };

/**
 * 2026-11-26（用户裁定补 **fail-closed**）：执行期"无法施加隔离"时的最终语义。
 *
 * 两条触发：① 配置 `sandbox.landlock.failClosed=true`；② **该命令已因"写隔离可证"免掉审批卡**
 * （`approvalSkipped`）—— 免审批是拿"会被真隔离"换来的，执行期做不到就必须拒绝，
 * 否则就是"已免审批却裸跑"。（纯函数，便于单测；与 bash 的同名判定同口径）
 */
export function resolvePowerShellFailClosed(input: {
  failClosed: boolean;
  approvalSkipped?: boolean;
}): boolean {
  return input.failClosed || input.approvalSkipped === true;
}

/**
 * 纯判据：powershell 是否应走 Windows 写隔离。
 *
 * 与 bash 门控同口径：
 *  - 仅 Windows（非 Windows 没有 pwsh 的写隔离实现 ⇒ 即便 `required` 也只能降级并告警）；
 *  - 总开关 `sandbox.landlock.enabled` 关闭 ⇒ 尊重（整体关掉沙箱子系统）；
 *  - `required`（非只读命令）⇒ **忽略 `bashEnabled`**（2026-11-26 用户裁定）。
 */
export function shouldSandboxPowerShell(input: {
  platform: NodeJS.Platform;
  enabled: boolean;
  bashEnabled: boolean;
  required?: boolean;
}): boolean {
  if (input.platform !== 'win32' || !input.enabled) return false;
  // 2026-12-07（N1）：显式只读命令（`required === false`）不写盘 ⇒ 不需要写隔离。
  // 真机背景（session_mxcv9h0hbc7e5835f5）：控制面标签为 Low 时沙箱初始化拒绝，
  // 连 `git log` / `bun --version` 都被拒；只读命令必须能绕开写授权校验。
  // 缺省 `undefined`（其他调用方未声明）仍沿用 bashEnabled 开关，不在此推断。
  if (input.required === false) return false;
  return input.bashEnabled || input.required === true;
}

/** 沙箱相关配置（由调用方从 `readLandlockConfig()` 取，测试可直接构造） */
export interface PowerShellSandboxConfig {
  failClosed: boolean;
  /** 额外可写目录（与 bash 共用 `sandbox.landlock.bashExtraWritablePaths`） */
  extraWritablePaths: string[];
}

/**
 * 在 Windows 写隔离下执行（**门控与配置由调用方判定**，便于单测注入）。
 *
 * 初始化不可用（helper 缺失 / 授权失败 / helper 自身失败）⇒ 按 `failClosed` 返回 `refused` 或 `plain`。
 */
export async function runPowerShellInWindowsSandbox(
  input: PowerShellRunInput,
  config: PowerShellSandboxConfig,
  deps: WindowsWriteIsolationDeps = {}
): Promise<PowerShellSandboxAttempt> {
  // 系统 %TEMP% 是整棵大树（打标签要 60s+）⇒ 不碰它；
  // 子进程 TEMP/TMP 指向本次运行专用叶子目录，只授权该叶子，避免共享 Temp 根递归传播。
  const windowsTemp = resolveWindowsSandboxTempDir();
  const env = buildWindowsShellSandboxEnv(input.env);

  const startedAt = Date.now();
  const outcome = await runWithWindowsWriteIsolation(
    {
      program: input.invocation.program,
      args: input.invocation.args,
      writableDirs: [
        input.cwd,
        resolveOutputDir(),
        resolveDownloadsDir(),
        // 2026-11-26：附件目录同为受管落点（与 bash 策略同口径）
        resolveAttachmentsDir(),
        windowsTemp,
        ...(input.sessionId
          ? [
              (() => {
                const leaf = resolveManagedSessionTempDir(input.sessionId!);
                try {
                  mkdirSync(leaf, { recursive: true });
                } catch {
                  // @ignore-catch 叶子创建失败时仍由写隔离 fail-closed
                }
                return leaf;
              })(),
            ]
          : []),
        ...config.extraWritablePaths,
        // 2026-12-15（P0-5）：工作区内既有子目录（output/01_work 等）显式授权
        ...(input.writeTargetDirs ?? []),
      ],
      cwd: input.cwd,
      env,
      timeoutMs: input.timeoutMs,
      maxBufferChars: BASH_EXEC_MAX_BUFFER_BYTES,
      ...(input.signal ? { signal: input.signal } : {}),
    },
    deps
  );

  /** 初始化不可用：按 failClosed 决定拒绝还是降级（与 bash 同口径） */
  const initFailure = (
    detail: string,
    reason: PowerShellSandboxRefusalReason = 'helper-unavailable',
    errorCode: PowerShellSandboxRefusalErrorCode = 'SANDBOX_UNAVAILABLE'
  ): PowerShellSandboxAttempt => {
    if (config.failClosed) {
      // G4 围栏 M0-①：failClosed 下"无法施加隔离 ⇒ 拒绝执行"属沙箱拦截
      recordSandboxViolation(
        'init-failed',
        'Windows 写隔离未就绪且 failClosed=true ⇒ 拒绝执行 powershell',
        { tool: 'powershell' }
      );
      return {
        kind: 'refused',
        reason,
        errorCode,
        message:
          `Windows 写隔离未就绪（${detail}；fail-closed：failClosed=true 或该命令已因写隔离可证而免审批）⇒ 拒绝执行 powershell。` +
          `请运行 bun run build:win-sandbox 构建 helper，或关闭该开关。［sandbox_denied: init］`,
      };
    }
    logger.warn(
      'Windows powershell 写隔离不可用 ⇒ 按 failClosed=false 降级普通执行',
      { detail }
    );
    return { kind: 'plain' };
  };

  if (outcome.kind === 'integrity-blocked') {
    // R-04（2026-12-05）：控制面/目标已处于 Low ⇒ 无条件拒绝（不受 failClosed=false 影响）
    recordSandboxViolation(
      'init-failed',
      '控制面或目标目录完整性为 Low ⇒ 拒绝执行 powershell（安全姿态拦截）',
      { tool: 'powershell' }
    );
    return {
      kind: 'refused',
      reason: 'integrity-blocked',
      errorCode: 'G1A_WIN_INTEGRITY_BLOCKED',
      message:
        `完整性标签自检未通过（${outcome.detail}）⇒ 拒绝执行 powershell。` +
        '该标签通常由 Liri 早前执行写隔离时临时降级、恢复失败/台账被剪除，或从祖先目录继承而来。' +
        '请先在 Medium/High 终端修复标签（icacls "<path>" /setintegritylevel (OI)(CI)Medium）后重试。' +
        '（该 icacls 修复只能由用户在其终端执行；助手侧调用会被安全层拒绝，不要重试）［sandbox_denied: init］',
    };
  }
  if (outcome.kind !== 'ran') {
    return initFailure(
      outcome.detail,
      outcome.kind === 'grant-failed' ? 'grant-failed' : 'helper-unavailable'
    );
  }
  if (outcome.result.helperFailed) {
    const detail =
      outcome.result.stderr.slice(0, 300) || 'helper 退出码 126';
    // helper 已启动，但 CreateProcessAsUser 找不到目标程序（GetLastError=2）：
    // 这是「子程序不存在」，不是「写隔离未就绪」，不能建议重新构建 helper。
    if (/GetLastError=2\b|ERROR_FILE_NOT_FOUND|ENOENT/i.test(detail)) {
      recordSandboxViolation(
        'init-failed',
        'PowerShell 可执行程序不存在 ⇒ 拒绝执行 powershell',
        { tool: 'powershell' }
      );
      return {
        kind: 'refused',
        reason: 'program-not-found',
        errorCode: 'POWERSHELL_EXECUTABLE_NOT_FOUND',
        message:
          `PowerShell 可执行程序不存在（${detail}）⇒ 无法启动 powershell；` +
          `已尝试 pwsh 与 powershell.exe，请检查 PowerShell 安装或 PATH。［sandbox_denied: init］`,
      };
    }
    return initFailure(detail);
  }

  logger.info('powershell: exec_ok', {
    mode: 'windows-low-il',
    exitCode: outcome.result.exitCode,
    durationMs: Date.now() - startedAt,
  });
  return { kind: 'sandboxed', result: outcome.result };
}

/**
 * 执行 PowerShell 命令（Windows 且开关开启时走写隔离）。
 *
 * 失败语义与原 `exec` 路径保持一致：非 0 退出码 / 超时都**抛错**，由
 * `PowerShellTool.execute` 的 catch 统一收口（分类、日志、RETRYABLE）。
 */
export async function runPowerShellCommand(
  input: PowerShellRunInput
): Promise<PowerShellRunResult> {
  // 复用 bash 的开关：不做第四个 sandbox 开关，避免「命令工具各自一套姿态」
  const config = readLandlockConfig();
  const required = input.sandboxRequired === true;
  const sandboxed = shouldSandboxPowerShell({
    platform: process.platform,
    enabled: config.enabled,
    bashEnabled: config.bashEnabled,
    required,
  });
  if (!sandboxed && required) {
    // 与 bash 的 `bash: sandbox_required_unavailable` 同口径：用户裁定「降级 + 保留审批卡」，
    // 但必须留可查证据（否则"危险命令没进沙箱"是完全静默的）
    logger.warn('powershell: sandbox_required_unavailable', {
      platform: process.platform,
      reason: !config.enabled ? 'master-off' : 'platform-unsupported',
    });
  }
  const attempt = sandboxed
    ? await runPowerShellInWindowsSandbox(
        input,
        {
          // 2026-11-26（fail-closed）：已因"能隔离"免审批的命令 ⇒ 执行期不可用必须拒绝
          failClosed: resolvePowerShellFailClosed({
            failClosed: config.failClosed,
            ...(input.approvalSkipped !== undefined
              ? { approvalSkipped: input.approvalSkipped }
              : {}),
          }),
          extraWritablePaths: config.bashExtraWritablePaths,
        },
        input.sandboxDeps ?? {}
      )
    : ({ kind: 'plain' } as PowerShellSandboxAttempt);

  if (attempt.kind === 'refused') return attempt;

  if (attempt.kind === 'plain') {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.env)) {
      if (value !== undefined) env[key] = value;
    }
    // Task 5：普通(非沙箱)路径也接入共享执行器（统一 timeout/abort 杀进程树、输出上限）。
    const result = await runShellProcess(
      {
        shell: 'pwsh',
        command: input.invocation.commandLine,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
        env,
      },
      {
        maxOutputChars: BASH_EXEC_MAX_BUFFER_BYTES,
        spawnSpec: {
          program: input.invocation.program,
          args: input.invocation.args,
        },
      }
    );
    if (result.status === 'timeout') {
      executionFailure(
        `Command timed out after ${input.timeoutMs}ms (ETIMEDOUT)`,
        { stdout: result.stdout, stderr: result.stderr }
      );
    }
    if (result.status === 'aborted') {
      executionFailure('Command aborted', {
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }
    if (result.exitCode === null) {
      executionFailure(
        result.stderr ||
          `PowerShell 启动失败（可执行程序：${input.invocation.program}）`,
        {
          stdout: result.stdout,
          stderr: result.stderr,
        }
      );
    }
    if (result.exitCode !== 0) {
      executionFailure(
        `Command failed: ${input.invocation.commandLine}\n${result.stderr}`,
        { stdout: result.stdout, stderr: result.stderr },
        { exitCode: result.exitCode }
      );
    }
    return { kind: 'ok', stdout: result.stdout, stderr: result.stderr };
  }

  const { result } = attempt;
  if (result.timedOut) {
    // 消息带 ETIMEDOUT：与 `exec` 超时的分类口径一致（catch 里据此判 RETRYABLE）
    executionFailure(
      `Command timed out after ${input.timeoutMs}ms (ETIMEDOUT)`,
      {
        stdout: result.stdout,
        stderr: result.stderr,
      }
    );
  }
  if (result.exitCode !== 0) {
    // 写被 MIC 拒绝时如实归因（与 bash 的 `［sandbox_denied: write］` 同形）
    const denied = isWindowsAccessDenied(result.stderr, input.commandIntent);
    if (denied) {
      // G4 围栏 M0-①：写入越界记一条违规（不落命令行正文）
      recordSandboxViolation(
        'write-denied',
        'powershell 写入被 Windows Low IL 沙箱拒绝',
        { tool: 'powershell', mode: 'windows-low-il' }
      );
    }
    const suffix = denied ? '［sandbox_denied: write］' : '';
    executionFailure(
      `PowerShell 退出码 ${result.exitCode ?? 'null'}${suffix}`,
      {
        stdout: result.stdout,
        stderr: result.stderr,
      },
      {
        ...(denied ? { sandboxDenied: 'write' as const } : {}),
        ...(typeof result.exitCode === 'number'
          ? { exitCode: result.exitCode }
          : {}),
      }
    );
  }

  // 2026-11-28（11-26 盘点 §7.10）：写隔离的拒绝只体现在 stderr，而 `pwsh` 的退出码由
  // **最后一条语句**决定（`New-Item … | Out-Null; "ok"` ⇒ exit 0）⇒ 成功路径也要判一次。
  // 只读命令不据此改判（避免 Windows 普通权限报错被误伤）。
  const sandboxDenied = classifyPowerShellWriteDenial({
    sandboxRequired: input.sandboxRequired,
    exitCode: result.exitCode,
    stderr: result.stderr,
    command: input.commandIntent,
  });
  if (sandboxDenied) {
    recordSandboxViolation(
      'write-denied',
      'powershell 写入被 Windows Low IL 沙箱拒绝（退出码为 0，拒绝只体现在 stderr）',
      { tool: 'powershell', mode: 'windows-low-il' }
    );
  }

  return {
    kind: 'ok',
    stdout: result.stdout,
    stderr: result.stderr,
    ...(sandboxDenied ? { sandboxDenied } : {}),
  };
}
