/**
 * OfficeCLI 统一调用客户端（办公域唯一执行入口）
 *
 * 所有需要调用本机 `officecli` 的路径（doc_generate / office:edit / file_convert 等）
 * 共用本模块：
 * - 二进制解析唯一来源：`OfficeCLIDetector.resolveNativeBinary()`（排除 .cmd/.bat/.ps1 shim）；
 * - `execFile` 参数数组直传（不经 shell，规避 Windows 特殊字符转义问题）；
 * - 失败原因统一提取：stderr → stdout JSON 信封 error → stdout → message。
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveNativeBinary } from './OfficeCLIDetector';

const logger = getLogger('doc:officeCli');

const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options?: {
    encoding?: BufferEncoding;
    timeout?: number;
    windowsHide?: boolean;
    maxBuffer?: number;
  }
) => Promise<{ stdout: string; stderr: string }>;

export interface OfficeCliRunResult {
  ok: boolean;
  error?: string;
  stdout?: string;
}

export interface OfficeCliRunOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

const OFFICE_CLI_DEFAULT_TIMEOUT_MS = 30_000;
const OFFICE_CLI_DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

/** 可直接 spawn 的 officecli 原生可执行文件绝对路径（找不到返回 null）。 */
export function resolveOfficeCliBinary(): string | null {
  return resolveNativeBinary();
}

/** 从 officecli 失败输出（JSON 信封）提取可读错误；非 JSON 返回 null。 */
function extractOfficeCliError(stdout: string): string | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(stdout.slice(start)) as {
      error?: { error?: string; code?: string } | string;
    };
    const err = parsed.error;
    if (typeof err === 'string' && err.trim()) {
      return err.trim();
    }
    if (err && typeof err !== 'string' && typeof err.error === 'string') {
      const code = typeof err.code === 'string' ? ` (${err.code})` : '';
      return `${err.error}${code}`;
    }
    return null;
  } catch {
    // @ignore-catch — 非 JSON 输出由调用方回退到原文
    return null;
  }
}

/** 检测 officecli 是否可用（与 runOfficeCLI 共用同一原生二进制解析）。 */
export async function isOfficeCLIAvailable(): Promise<boolean> {
  const binPath = resolveOfficeCliBinary();
  if (!binPath) return false;
  try {
    await execFileAsync(binPath, ['--version'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return true;
  } catch {
    // @ignore-catch — 版本探测失败即视为 officecli 不可用，由调用方走原生回退
    return false;
  }
}

/** 调用 officecli 子命令（参数数组直传，原生可执行文件，无 shell 转义问题）。 */
export async function runOfficeCLI(
  args: string[],
  options: OfficeCliRunOptions = {}
): Promise<OfficeCliRunResult> {
  const binPath = resolveOfficeCliBinary();
  if (!binPath) {
    return {
      ok: false,
      error:
        '未找到可用的 officecli 原生可执行文件（.cmd/.bat 脚本 shim 不受支持）',
    };
  }

  logger.info('调用 officecli', { args: args.slice(0, 4) });

  try {
    const { stdout } = await execFileAsync(binPath, args, {
      encoding: 'utf-8',
      timeout: options.timeoutMs ?? OFFICE_CLI_DEFAULT_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: options.maxBuffer ?? OFFICE_CLI_DEFAULT_MAX_BUFFER,
    });
    return { ok: true, stdout: String(stdout).trim() };
  } catch (error) {
    const e = error as {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    const stdout = String(e.stdout ?? '').trim();
    const stderr = String(e.stderr ?? '').trim();
    logger.warn('officecli 调用失败', {
      code: e.code,
      stderr: stderr.slice(0, 300),
      error: e.message,
    });

    return {
      ok: false,
      stdout,
      error:
        stderr ||
        extractOfficeCliError(stdout) ||
        stdout ||
        e.message ||
        'officecli 返回非零状态码',
    };
  }
}

/** 解析 officecli 的 `--json` 输出并确认 success 不为 false。 */
export function assertOfficeCliJsonOk(result: OfficeCliRunResult): unknown {
  if (!result.ok) {
    throw new Error(result.error || 'officecli 调用失败');
  }
  const stdout = result.stdout ?? '';
  if (!stdout) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // @ignore-catch — 非 JSON 输出由调用方按普通 stdout 处理
    return null;
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed as { success?: unknown }).success === false
  ) {
    const message =
      (parsed as { error?: unknown; message?: unknown }).error ??
      (parsed as { message?: unknown }).message ??
      'officecli 返回 success=false';
    throw new Error(String(message));
  }
  return parsed;
}
