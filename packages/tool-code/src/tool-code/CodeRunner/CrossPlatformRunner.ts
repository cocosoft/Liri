/**
 * CodeRunner 跨平台受限子进程执行器（CM-3b）
 *
 * 流程：
 *   1. 临时目录（resolveTempDir()/code-mode/<sessionId>/，路径复用 @modules/core/paths）
 *   2. 写用户脚本 + wrapper（generateWrapperScript）
 *   3. spawn `bun run wrapper.ts user.ts`（bun 可执行文件 = process.execPath）
 *   4. runRpcChildProcess：stdout 逐行解析 JSON 帧 → 分发 CodeRunnerBridge.handleRequest
 *      → 响应写回 stdin；done/error 帧结束；stderr 收集（体积上限）；超时两阶段 kill
 *
 * 输出体积：单帧 256KB 上限；stderr 256KB 上限（防背压阻塞，方案 P2-10）。
 *
 * Linux 环境由 LinuxSandboxRunner 复用 prepareRunDir + runRpcChildProcess，
 * 仅进程隔离手段不同（landlock-run 包装）。
 */

import { spawn, execFileSync, type ChildProcess } from 'child_process';
import { promises as fs } from 'fs';
import { join, isAbsolute } from 'path';
import { resolveTempDir } from '@openliri/infra/environment';
import { CODE_RUNNER_EXIT_WATCHDOG_MS } from '@openliri/infra/constants';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

import { generateWrapperScript } from './wrapper';
import { generatePythonWrapperScript } from './pythonWrapper';
import { CodeRunnerBridge } from './RuntimeBridge';
import { resolveBunRuntime, bunRuntimeUnavailableResult } from './bunRuntime';
import { resolvePythonRuntime } from './pythonRuntime';
import { PTC_INSPECT_LIMIT_CHARS, PTC_SURFACE_FILE } from './ptcProtocol';
import { DEFAULT_CODE_RUN_MAX_RSS_MB, readChildRssKb } from './memoryGuard';
import type { CodeRunResult } from './types';

const logger = getLogger('tools:CodeRunner:runner');

/** 默认超时（ms） */
const CROSS_PLATFORM_RUNNER_DEFAULT_TIMEOUT_MS = 60_000;
/** 单帧输出体积上限（字节） */
const FRAME_LIMIT_BYTES = 256 * 1024;
/** stderr 收集上限（字节） */
const STDERR_LIMIT_BYTES = 256 * 1024;
/** 两阶段终止优雅等待（ms） */
const KILL_GRACE_MS = 2000;
/**
 * 退出事件兜底轮询间隔（ms）—— 唯一事实来源在 `@openliri/infra/constants`
 * （`LIRI_CODE_RUNNER_EXIT_WATCHDOG_MS` 可覆盖，默认 250）。
 *
 * 2026-11-15（CI 实测 macOS 偶发）：子进程已退出且 `exitCode` 已可读，但 `exit` 事件
 * 偶发不投递 ⇒ 等待方永久挂起（`G1-A2` 用例固定卡到 20s 测试超时）。轮询 `exitCode`
 * 补齐这一路，不依赖事件投递时序。
 */
const EXIT_WATCHDOG_INTERVAL_MS = CODE_RUNNER_EXIT_WATCHDOG_MS;
/** 两阶段 kill 之后的强制结算宽限（ms）：信号已发仍无 exit ⇒ 判超时，Promise 不得永久挂起 */
const EXIT_FORCE_SETTLE_GRACE_MS = KILL_GRACE_MS + 1000;

export interface CodeRunnerExecOptions {
  sessionId: string;
  code: string;
  bridge: CodeRunnerBridge;
  /** 执行语言（缺省 ts；python 为实验性 opt-in） */
  language?: 'ts' | 'python';
  /** 超时（默认 60s） */
  timeoutMs?: number;
  /** 父级取消信号（中止时 kill 子进程树） */
  signal?: AbortSignal;
  /** 运行时路径（Bun 或 Python；由 runCodeRunnerSafely 解析；缺省内部解析） */
  runtimePath?: string;
  /** Python 只读路径（Linux Landlock 额外放行 stdlib/prefix） */
  runtimeReadPaths?: string[];
  /** PTC：pinned 工具名（存在则 wrapper 暴露 tools.* 并启用 inspect/auto-done） */
  ptc?: { toolNames: string[] };
  /** 子进程 RSS 上限（MB；null/0 = 关闭；缺省 512） */
  maxRssMb?: number | null;
  /** 临时目录根（默认 resolveTempDir()/code-mode） */
  tempRoot?: string;
}

/** 依据语言构造 spawn 参数（不含可执行文件路径） */
export function buildRuntimeSpawnArgs(
  wrapperPath: string,
  language: 'ts' | 'python' = 'ts'
): string[] {
  if (language === 'python') return [wrapperPath, 'user.py'];
  return ['run', wrapperPath, 'user.ts'];
}

/** 依据语言构造 shell 命令串（Linux Landlock / macOS Seatbelt 共用） */
export function buildRuntimeShellCommand(
  runtimePath: string,
  wrapperPath: string,
  language: 'ts' | 'python' = 'ts'
): string {
  if (language === 'python') {
    return `"${runtimePath}" "${wrapperPath}" user.py`;
  }
  return `"${runtimePath}" run "${wrapperPath}" user.ts`;
}

/** 运行目录准备结果 */
export interface CodeRunnerRunDir {
  runDir: string;
  wrapperPath: string;
  userScriptPath: string;
  language: 'ts' | 'python';
}

/** RPC 子进程执行选项 */
export interface RpcChildOptions {
  bridge: CodeRunnerBridge;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 子进程 RSS 上限（MB；null/0 = 关闭；缺省 512） */
  maxRssMb?: number | null;
  /** RSS 轮询间隔（ms；测试注入） */
  rssPollIntervalMs?: number;
  /** RSS 读取器（测试注入） */
  readChildRssMb?: (pid: number) => Promise<number | null>;
}

/**
 * 准备运行目录：写用户脚本 + wrapper（两执行器共用）
 */
export async function prepareRunDir(
  opts: Pick<
    CodeRunnerExecOptions,
    'sessionId' | 'code' | 'tempRoot' | 'ptc' | 'language'
  >
): Promise<CodeRunnerRunDir> {
  const tempRoot = opts.tempRoot ?? join(resolveTempDir(), 'code-mode');
  const runDir = join(tempRoot, opts.sessionId);
  await fs.mkdir(runDir, { recursive: true });
  const language = opts.language === 'python' ? 'python' : 'ts';
  const userScriptPath = join(
    runDir,
    language === 'python' ? 'user.py' : 'user.ts'
  );
  const wrapperPath = join(
    runDir,
    language === 'python' ? 'wrapper.py' : 'wrapper.ts'
  );
  await fs.writeFile(userScriptPath, opts.code, 'utf8');
  await fs.writeFile(
    wrapperPath,
    language === 'python'
      ? generatePythonWrapperScript()
      : generateWrapperScript(),
    'utf8'
  );
  const surfacePath = join(runDir, PTC_SURFACE_FILE);
  if (opts.ptc) {
    await fs.writeFile(
      surfacePath,
      JSON.stringify({ toolNames: opts.ptc.toolNames }),
      'utf8'
    );
  } else {
    // runDir 按会话复用：关闭 PTC 时清掉陈旧 surface，避免误暴露 tools.*
    await fs.rm(surfacePath, { force: true });
  }
  return { runDir, wrapperPath, userScriptPath, language };
}

/**
 * RPC 子进程执行核心（两执行器共用）：
 * stdout 帧解析 → bridge 分发 → stdin 响应；done/error 结束；超时两阶段 kill。
 */
export async function runRpcChildProcess(
  child: ChildProcess,
  opts: RpcChildOptions
): Promise<CodeRunResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? CROSS_PLATFORM_RUNNER_DEFAULT_TIMEOUT_MS;

  return await new Promise<CodeRunResult>((resolvePromise) => {
    const logs: string[] = [];
    const toolCalls: CodeRunResult['toolCalls'] = [];
    let stderrBytes = 0;
    let stderrTruncated = false;
    let settled = false;
    let output: unknown;
    let ptcOutput: string | undefined;
    let ptcTruncated = false;
    let errorCode: string | undefined;
    let structuredError: CodeRunResult['structuredError'];
    let killedByTimeout = false;
    /** G1-A2：真实退出码（`exit` 事件带出；未退出即 settle 时为 null） */
    let lastExitCode: number | null = null;

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let exitWatchdog: ReturnType<typeof setInterval> | undefined;
    let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let rssPollTimer: ReturnType<typeof setInterval> | undefined;
    let rssPollInFlight = false;
    let abortListener: (() => void) | undefined;

    const settle = (status: CodeRunResult['status'], error?: string): void => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (exitWatchdog) clearInterval(exitWatchdog);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (rssPollTimer) clearInterval(rssPollTimer);
      if (abortListener)
        opts.signal?.removeEventListener('abort', abortListener);
      twoPhaseKill(child);
      resolvePromise({
        status,
        output,
        ...(ptcOutput !== undefined ? { ptcOutput } : {}),
        ...(ptcTruncated ? { ptcTruncated: true } : {}),
        ...(errorCode ? { errorCode } : {}),
        error,
        structuredError,
        logs,
        toolCalls,
        durationMs: Date.now() - startedAt,
        ...(lastExitCode !== null ? { exitCode: lastExitCode } : {}),
      });
    };

    /** PTC inspect 输出：宿主侧再兜底截断（wrapper 已截断，防伪造/版本差异） */
    const capturePtcOutput = (raw: unknown, alreadyTruncated = false): void => {
      if (typeof raw !== 'string') return;
      let text = raw;
      if (text.length > PTC_INSPECT_LIMIT_CHARS) {
        text = text.slice(0, PTC_INSPECT_LIMIT_CHARS);
        ptcTruncated = true;
      }
      ptcOutput = text;
      if (alreadyTruncated) ptcTruncated = true;
    };

    if (opts.signal) {
      abortListener = () => {
        if (!settled) settle('canceled', 'code runner aborted');
      };
      if (opts.signal.aborted) {
        abortListener();
      } else {
        opts.signal.addEventListener('abort', abortListener, { once: true });
      }
    }

    // Phase 3：子进程 RSS 硬上限（超限两阶段 kill；探测失败不误杀）
    const maxRssMb =
      opts.maxRssMb === undefined ? DEFAULT_CODE_RUN_MAX_RSS_MB : opts.maxRssMb;
    if (
      !settled &&
      typeof maxRssMb === 'number' &&
      maxRssMb > 0 &&
      typeof child.pid === 'number' &&
      child.pid > 0
    ) {
      const pid = child.pid;
      const reader = opts.readChildRssMb ?? ((p: number) => readChildRssKb(p));
      const interval = Math.max(10, opts.rssPollIntervalMs ?? 1000);
      rssPollTimer = setInterval(() => {
        if (settled || rssPollInFlight) return;
        rssPollInFlight = true;
        void reader(pid)
          .then((rssKb) => {
            if (settled || rssKb === null || rssKb === undefined) return;
            const rssMb = rssKb / 1024;
            if (rssMb > maxRssMb) {
              errorCode = 'MEMORY_LIMIT_EXCEEDED';
              structuredError = {
                type: 'MemoryLimitExceeded',
                message: `code_run memory ${Math.round(rssMb)}MB exceeded limit ${maxRssMb}MB`,
              };
              logger.warn('code_run memory limit exceeded', {
                rssMb: Math.round(rssMb),
                limitMb: maxRssMb,
              });
              settle(
                'failed',
                `[MEMORY_LIMIT_EXCEEDED] ${structuredError.message}`
              );
            }
          })
          .finally(() => {
            rssPollInFlight = false;
          });
      }, interval);
      rssPollTimer.unref?.();
    }

    /**
     * 子进程退出结算（`exit` / `close` 事件与 `exitCode` 轮询共用）。
     *
     * G1-A2：先记退出码 —— `settle` 会立即 resolve，必须在它之前落值。
     */
    function observeExit(code: number | null): void {
      lastExitCode = code;
      if (settled) return;
      if (killedByTimeout) {
        settle('timeout', 'code runner timed out');
      } else if (code !== 0) {
        settle('failed', `code runner exited with code ${code}`);
      } else {
        settle('failed', 'code runner exited without done()');
      }
    }

    killTimer = setTimeout(() => {
      killedByTimeout = true;
      twoPhaseKill(child);
    }, timeoutMs);

    // 2026-11-15：退出事件兜底 —— 事件偶发不投递时按 `exitCode` 补齐（见常量注释）
    exitWatchdog = setInterval(() => {
      if (settled) return;
      const code = child.exitCode;
      if (code !== null) observeExit(code);
    }, EXIT_WATCHDOG_INTERVAL_MS);
    // 计时器不得反向保活事件循环
    exitWatchdog.unref?.();

    // 强制结算兜底：两阶段 kill 后仍无 exit ⇒ 判超时（Promise 不得永久挂起）
    forceSettleTimer = setTimeout(() => {
      settle('timeout', 'code runner timed out (no exit event)');
    }, timeoutMs + EXIT_FORCE_SETTLE_GRACE_MS);
    forceSettleTimer.unref?.();

    // ─── stdout：JSON 帧解析 → 分发 RPC ───
    let stdoutBuffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx);
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        void handleFrame(line.trim());
        newlineIdx = stdoutBuffer.indexOf('\n');
      }
    });

    const handleFrame = async (line: string): Promise<void> => {
      if (!line || settled) return;
      if (line.length > FRAME_LIMIT_BYTES) {
        logs.push('[CodeRunner] frame exceeded 256KB limit, dropped');
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // @ignore-catch — 非 JSON 帧输出记录后跳过
        logs.push(`[CodeRunner] non-frame stdout: ${line.slice(0, 200)}`);
        return;
      }

      const method = msg.method;
      if (method === 'done') {
        output = msg.result;
        capturePtcOutput(msg.ptcOutput, msg.ptcTruncated === true);
        settle('completed');
        return;
      }
      if (method === 'error') {
        structuredError = msg.error as CodeRunResult['structuredError'];
        capturePtcOutput(msg.ptcOutput, msg.ptcTruncated === true);
        settle('failed', structuredError?.message ?? 'code runner error');
        return;
      }
      if (typeof msg.id === 'number' && typeof method === 'string') {
        try {
          const response = await opts.bridge.handleRequest({
            id: msg.id as number,
            method: method as
              | 'callTool'
              | 'readContext'
              | 'writeOutput'
              | 'emitEvent',
            params: (msg.params as Record<string, unknown>) ?? {},
          });
          if (settled) return;

          let subcallOutcome:
            | { ok?: boolean; error?: string; errorCode?: string }
            | undefined;
          if (method === 'callTool') {
            subcallOutcome = response.result as
              | { ok?: boolean; error?: string; errorCode?: string }
              | undefined;
            const params = msg.params as Record<string, unknown> | undefined;
            const name = String(params?.name ?? '');
            toolCalls.push({
              name,
              argsHash: hashArgs(
                params?.args as Record<string, unknown> | undefined
              ),
              ok: response.ok && subcallOutcome?.ok !== false,
              ...(subcallOutcome?.errorCode
                ? { errorCode: subcallOutcome.errorCode }
                : {}),
              truncatedResult: response.ok
                ? truncate(JSON.stringify(response.result), 200)
                : undefined,
            });
            // 子调用配额用尽 ⇒ 终止整个程序（不再写回响应，直接 kill）
            if (subcallOutcome?.errorCode === 'SUB_CALL_LIMIT_EXCEEDED') {
              errorCode = 'SUB_CALL_LIMIT_EXCEEDED';
              const message =
                typeof subcallOutcome.error === 'string'
                  ? subcallOutcome.error
                  : 'sub-call limit exceeded';
              structuredError = { type: 'SubCallLimitExceeded', message };
              settle('failed', `[SUB_CALL_LIMIT_EXCEEDED] ${message}`);
              return;
            }
            // 工作区切换 ⇒ 立即中止程序（不再把结果写回脚本）
            if (subcallOutcome?.errorCode === 'WORKSPACE_CHANGED') {
              errorCode = 'WORKSPACE_CHANGED';
              const message =
                typeof subcallOutcome.error === 'string'
                  ? subcallOutcome.error
                  : 'session workspace changed';
              structuredError = { type: 'WorkspaceChanged', message };
              settle('canceled', `[WORKSPACE_CHANGED] ${message}`);
              return;
            }
          }

          child.stdin?.write(JSON.stringify(response) + '\n');
        } catch (error) {
          void handleError(error, {
            module: 'tools:CodeRunner',
            action: 'handle_rpc_frame',
          });
        }
      }
    };

    // ─── stderr：用户脚本日志（体积上限截断）───
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= STDERR_LIMIT_BYTES) {
        if (!stderrTruncated) {
          logs.push(
            `[CodeRunner] stderr exceeded ${STDERR_LIMIT_BYTES} bytes, truncated`
          );
          stderrTruncated = true;
        }
        return;
      }
      stderrBytes += chunk.length;
      const text = chunk.toString('utf8');
      const remaining = STDERR_LIMIT_BYTES - (stderrBytes - chunk.length);
      logs.push(text.slice(0, remaining));
    });

    // ─── 进程退出兜底 ───
    // `exit` 为主；`close` 补 stdio 关闭时序差异（Bun 各平台不一致），两者共用同一结算
    child.on('exit', observeExit);
    child.on('close', observeExit);
    child.on('error', (error) => {
      if (settled) return;
      settle('failed', `spawn error: ${error.message}`);
    });
  });
}

/**
 * 执行编排代码（跨平台受限子进程）
 */
export async function runCodeRunner(
  opts: CodeRunnerExecOptions
): Promise<CodeRunResult> {
  const language = opts.language === 'python' ? 'python' : 'ts';
  let runtimePath = opts.runtimePath;
  if (!runtimePath) {
    if (language === 'python') {
      const py = await resolvePythonRuntime();
      if (!py.available || !py.path) {
        return bunRuntimeUnavailableResult(
          py.reason ?? 'Python runtime unavailable'
        );
      }
      runtimePath = py.path;
    } else {
      const runtime = resolveBunRuntime();
      if (!runtime.available || !runtime.path) {
        return bunRuntimeUnavailableResult(
          runtime.reason ?? 'Bun runtime unavailable'
        );
      }
      runtimePath = runtime.path;
    }
  }
  const { runDir, wrapperPath } = await prepareRunDir(opts);
  // 可执行文件 = 解析到的真实运行时（编译产物下不是 process.execPath）
  const child = spawn(
    runtimePath,
    buildRuntimeSpawnArgs(wrapperPath, language),
    {
      cwd: runDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      // O4（v7.1）"终止按进程组"：POSIX 下让子进程**自成进程组**（组长 pid == 子进程 pid），
      // 使 `process.kill(-pid, sig)` 能一次终止整组（含用户脚本派生的孙进程）。
      // Windows 不需要（`taskkill /T` 按父子树终止），且避免多开控制台窗口。
      detached: process.platform !== 'win32',
    }
  );
  return runRpcChildProcess(child, {
    bridge: opts.bridge,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    maxRssMb: opts.maxRssMb,
  });
}

/**
 * 两阶段终止 —— **按进程组/进程树**（O4 v7.1；原实现只 `child.kill()` 直接子进程）。
 *
 * **为什么必须按组/树**：CodeRunner 执行的是**用户脚本**，它常再派生 shell/子进程；
 * 只 kill 直接子进程会留下**孙进程**（孤儿）—— 继续占用 CPU、继续改写工作目录。
 *
 * 平台差异（先例：[cli-runner/index.ts:205-220](file:///e:/PY/Documents/CODES/PY_APP/app/src/agent/cli-runner/index.ts#L205-L220)）：
 * - **Windows**：`taskkill /PID <pid> /T /F` 按**父子树**终止（不依赖进程组语义）。
 *   Windows 无 POSIX 信号 ⇒ 没有"先 SIGTERM 再 SIGKILL"的余地（`child.kill()` 本身即强杀）。
 * - **POSIX**：子进程以 `detached: true` 启动 ⇒ 自成进程组，用 `process.kill(-pid, sig)`
 *   终止**整组**；先 `SIGTERM`，`KILL_GRACE_MS` 后 `SIGKILL`。
 * - 组/树终止不可用（进程已退出、权限不足、未以 detached 启动等）⇒ **回退 `child.kill(sig)`**
 *   ⇒ 任何情况下都**不弱于**旧行为。
 *
 * ⚠ 误杀边界：只作用于**该子进程自己的进程组/父子树**，不使用 `process.kill(0)` 这类全量信号。
 *
 * 导出供直接单测（本函数的正确性依赖真实进程行为，无法用纯桩覆盖）。
 */
export function twoPhaseKill(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;

  if (process.platform === 'win32') {
    killWindowsProcessTree(child);
    return;
  }

  const pid = child.pid;
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    if (pid === undefined) return false;
    try {
      process.kill(-pid, signal); // 负 pid = 进程组
      return true;
    } catch {
      // @ignore-catch — 发送进程组信号失败时返回 false
      return false;
    }
  };

  if (!signalGroup('SIGTERM')) {
    try {
      child.kill('SIGTERM');
    } catch {
      // @ignore-catch — 子进程可能已退出
      /* already exited */
    }
  }

  const sigkillTimer = setTimeout(() => {
    if (child.exitCode !== null) return;
    if (!signalGroup('SIGKILL')) {
      try {
        child.kill('SIGKILL');
      } catch {
        // @ignore-catch — 子进程可能已退出
        /* already exited */
      }
    }
  }, KILL_GRACE_MS);
  child.once('exit', () => clearTimeout(sigkillTimer));
}

/** Windows：`taskkill /T` 终止整棵父子树（同步执行 —— kill 语义要求"发出即生效"） */
function killWindowsProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
    });
  } catch {
    // @ignore-catch — taskkill 失败时回退单进程强杀
    // 进程已退出 / taskkill 不可用 ⇒ 回退单进程强杀（与旧行为等价）
    try {
      child.kill();
    } catch {
      // @ignore-catch — 子进程可能已退出
      /* already exited */
    }
  }
}

/** 参数哈希（内部调用摘要，CM-5） */
function hashArgs(args: Record<string, unknown> | undefined): string {
  const raw = JSON.stringify(args ?? {});
  let hash = 0;
  for (let i = 0; i < raw.length; i++) {
    hash = (hash * 31 + raw.charCodeAt(i)) >>> 0;
  }
  return hash.toString(16);
}

/** 截断到上限 */
function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + '…' : text;
}

/** 供外部判断绝对路径（保留，onResolve 放行语义对齐） */
export function isAbsolutePath(p: string): boolean {
  return isAbsolute(p);
}
