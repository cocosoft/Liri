/**
 * 统一 Shell 执行器/输出/失败归因（Task 5）。
 * 纯函数部分可独立测试；runShellProcess 负责统一 spawn 生命周期、超时/取消进程树、GBK/UTF-8 解码与截断。
 */
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { configManager } from '@openliri/infra/config';
import type {
  ShellExecutionResult,
  ShellFailureKind,
  ShellRequest,
} from './shellContract';
import {
  SHELL_CHILD_ERROR_EVENT,
  SHELL_STATUS_ABORTED,
  SHELL_STATUS_ERROR,
} from './shellContract';
import { resolvePowerShellExecutable } from './powerShellExecutable';

export interface NormalizeShellFailureInput {
  aborted?: boolean;
  timedOut?: boolean;
  exitCode?: number | null;
  expectedNonzeroExit?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

/** 统一失败归因：aborted/timeout 与 tool_error/env_unavailable 严格区分 */
export function normalizeShellFailureKind(
  input: NormalizeShellFailureInput
): ShellFailureKind {
  if (input.aborted) return SHELL_STATUS_ABORTED;
  if (input.timedOut) return 'timeout';
  if (input.errorCode) {
    const code = input.errorCode.toUpperCase();
    if (code === 'ENOENT' || code === 'EACCES') return 'env_unavailable';
  }
  if (input.exitCode === 0) return 'success';
  if (input.expectedNonzeroExit) return 'expected_nonzero_exit';
  const text = (input.errorMessage ?? '').toLowerCase();
  if (
    text.includes('low mandatory level') ||
    text.includes('完整性') ||
    text.includes('integrity')
  ) {
    return 'sandbox_integrity_blocked';
  }
  if (
    text.includes('safety_blocked') ||
    (/access is denied/.test(text) && text.includes('sandbox'))
  ) {
    return 'safety_blocked';
  }
  if (
    text.includes('command not found') ||
    text.includes('不是内部或外部命令') ||
    text.includes('not recognized')
  ) {
    return 'tool_error';
  }
  return 'tool_error';
}

export interface TruncatedShellOutput {
  stdout: string;
  stderr: string;
  truncated: boolean;
}

/** 统一输出截断：保留头尾并给出统一提示（勿用 head/tail） */
export function truncateShellOutput(
  stdout: string,
  stderr: string,
  options: { maxChars?: number; keepTailChars?: number } = {}
): TruncatedShellOutput {
  const maxChars = Math.max(1, options.maxChars ?? 200_000);
  const keepTailChars = Math.min(
    Math.max(0, options.keepTailChars ?? 10_000),
    Math.floor(maxChars / 2)
  );
  let truncated = false;
  const trim = (text: string): string => {
    if (text.length <= maxChars) return text;
    truncated = true;
    const headLength = Math.max(0, maxChars - keepTailChars);
    const head = text.slice(0, headLength);
    const tail = keepTailChars > 0 ? text.slice(-keepTailChars) : '';
    return (
      head +
      `\n\n[输出已截断：原长 ${text.length} 字符，保留头 ${head.length} + 尾 ${tail.length}；输出自动截断，勿用 head/tail]\n\n` +
      tail
    );
  };
  return {
    stdout: trim(stdout),
    stderr: trim(stderr),
    truncated,
  };
}

/** 解码命令输出：优先 UTF-8；出现替换字符时回退 GBK（Windows cmd 常见） */
export function decodeShellOutput(
  input: Buffer | Uint8Array | string,
  encoding?: 'utf-8' | 'gbk'
): string {
  if (typeof input === 'string') return input;
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (encoding === 'gbk') {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      /* @ignore-catch 当前运行时无 GBK 解码器时回退 UTF-8，不阻断命令输出 */
      return buffer.toString('utf-8');
    }
  }
  const utf8 = buffer.toString('utf-8');
  if (!utf8.includes('\uFFFD')) return utf8;
  // UTF-8 解码失败（cmd 默认 GBK）⇒ 尝试 GBK，仍失败则保留 UTF-8
  try {
    const gbk = new TextDecoder('gbk').decode(buffer);
    if (!gbk.includes('\uFFFD')) return gbk;
  } catch {
    /* @ignore-catch GBK 解码器不可用时保留 utf8 替换结果 */
  }
  return utf8;
}

export function decodeShellBuffer(
  input: Buffer | Uint8Array | string,
  encoding?: 'utf-8' | 'gbk'
): string {
  return decodeShellOutput(input, encoding);
}

const SHELL_EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function shellSpawnSpec(
  shell: ShellRequest['shell'],
  command: string
): {
  program: string;
  args: string[];
  options: SpawnOptions;
} {
  if (shell === 'windows-cmd') {
    return {
      program: configManager.env('ComSpec') || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
      options: { windowsVerbatimArguments: true },
    };
  }
  if (shell === 'powershell') {
    return {
      program: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      options: {},
    };
  }
  if (shell === 'pwsh') {
    return {
      program: resolvePowerShellExecutable(),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      options: {},
    };
  }
  return {
    program: '/bin/bash',
    args: ['-lc', command],
    options: {},
  };
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  try {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      const killer = spawn(
        'taskkill',
        ['/PID', String(child.pid), '/T', '/F'],
        {
          stdio: 'ignore',
          windowsHide: true,
        }
      );
      killer.unref?.();
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* @ignore-catch 进程组强杀失败时回退单进程 kill */
        child.kill('SIGKILL');
      }
    }
  } catch {
    /* @ignore-catch Windows taskkill 启动失败时回退 child.kill，不掩盖 aborted/timeout */
    try {
      child.kill('SIGKILL');
    } catch {
      /* @ignore-catch 子进程已退出/无法强杀，结果仍按 aborted/timeout 结算 */
    }
  }
}

/**
 * 统一 shell 执行入口（Task 5）。超时/取消会杀进程树、清理 timer/listener，并返回统一结果。
 */
export async function runShellProcess(
  request: ShellRequest,
  options: {
    maxOutputChars?: number;
    expectedNonzeroExit?: boolean;
    /** #Task5：平台适配器可显式传入 spawn 规格（如 PowerShell -EncodedCommand） */
    spawnSpec?: {
      program: string;
      args: string[];
      options?: SpawnOptions;
    };
  } = {}
): Promise<ShellExecutionResult> {
  const command = request.command;
  if (!command.trim()) {
    return {
      shell: request.shell,
      status: SHELL_STATUS_ERROR,
      failureKind: 'tool_error',
      exitCode: null,
      stdout: '',
      stderr: '命令为空',
      truncated: false,
      durationMs: 0,
    };
  }
  const startedAt = Date.now();
  const spec = options.spawnSpec ?? shellSpawnSpec(request.shell, command);

  let child: ChildProcess | undefined;
  try {
    child = spawn(spec.program, spec.args, {
      cwd: request.cwd,
      env: { ...configManager.envSnapshot(), ...(request.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      ...spec.options,
    });
  } catch (error) {
    /* @ignore-catch 同步 spawn 抛错已转成结构化 ShellExecutionResult 返回 */
    const err = error as NodeJS.ErrnoException;
    return {
      shell: request.shell,
      status: SHELL_STATUS_ERROR,
      failureKind: normalizeShellFailureKind({
        errorCode: err.code,
        errorMessage: err.message,
      }),
      exitCode: null,
      stdout: '',
      stderr: err.message,
      truncated: false,
      durationMs: Date.now() - startedAt,
    };
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let settled = false;
  let aborted = false;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  let resolvePromise!: (result: ShellExecutionResult) => void;
  const resultPromise = new Promise<ShellExecutionResult>((resolve) => {
    resolvePromise = resolve;
  });

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    request.signal?.removeEventListener('abort', onAbort);
  };
  const finish = (
    exitCode: number | null,
    extra?: { errorCode?: string; errorMessage?: string }
  ) => {
    if (settled) return;
    settled = true;
    cleanup();
    const stdout = decodeShellOutput(Buffer.concat(stdoutChunks));
    const stderr = decodeShellOutput(Buffer.concat(stderrChunks));
    const truncatedOut = truncateShellOutput(stdout, stderr, {
      maxChars: options.maxOutputChars,
    });
    const status: ShellExecutionResult['status'] = aborted
      ? SHELL_STATUS_ABORTED
      : timedOut
        ? 'timeout'
        : exitCode === 0
          ? 'success'
          : SHELL_STATUS_ERROR;
    const failureKind = normalizeShellFailureKind({
      aborted,
      timedOut,
      exitCode,
      expectedNonzeroExit: options.expectedNonzeroExit,
      ...extra,
    });
    resolvePromise({
      shell: request.shell,
      status,
      failureKind,
      exitCode,
      stdout: truncatedOut.stdout,
      stderr: truncatedOut.stderr,
      truncated: truncatedOut.truncated || stdoutTruncated || stderrTruncated,
      durationMs: Date.now() - startedAt,
      ...(extra?.errorCode ? { metadata: { errorCode: extra.errorCode } } : {}),
    });
  };
  const onAbort = () => {
    if (settled) return;
    aborted = true;
    if (child) void killProcessTree(child);
    finish(null);
  };
  request.signal?.addEventListener('abort', onAbort, { once: true });
  if (request.signal?.aborted) onAbort();
  if (request.timeoutMs && request.timeoutMs > 0) {
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (child) void killProcessTree(child);
      finish(null);
    }, request.timeoutMs);
  }
  child.stdout?.on('data', (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stdoutBytes + buffer.length > SHELL_EXEC_MAX_BUFFER_BYTES) {
      stdoutTruncated = true;
      const remain = Math.max(0, SHELL_EXEC_MAX_BUFFER_BYTES - stdoutBytes);
      if (remain > 0) {
        stdoutChunks.push(buffer.subarray(0, remain));
        stdoutBytes += remain;
      }
      return;
    }
    stdoutChunks.push(buffer);
    stdoutBytes += buffer.length;
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes + buffer.length > SHELL_EXEC_MAX_BUFFER_BYTES) {
      stderrTruncated = true;
      const remain = Math.max(0, SHELL_EXEC_MAX_BUFFER_BYTES - stderrBytes);
      if (remain > 0) {
        stderrChunks.push(buffer.subarray(0, remain));
        stderrBytes += remain;
      }
      return;
    }
    stderrChunks.push(buffer);
    stderrBytes += buffer.length;
  });
  child.on(SHELL_CHILD_ERROR_EVENT, (error: NodeJS.ErrnoException) => {
    finish(null, { errorCode: error.code, errorMessage: error.message });
  });
  child.on('close', (code) => {
    finish(code);
  });
  return resultPromise;
}
