/**
 * OfficeCLI 调用客户端（统一原生二进制解析，修复 Windows `.cmd` shim 与参数转义问题）。
 *
 * 解析器复用 `@openliri/office/doc/detection/OfficeCLIDetector` 的 `resolveNativeBinary()`
 * （它已处理 npm vendor 路径、PATH/PATHEXT，并显式排除 `.cmd/.bat/.ps1` 脚本 shim）。
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('tools:officeCli');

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

/** 解析可直接 spawn 的 officecli 原生可执行文件绝对路径（找不到返回 null）。 */
export async function resolveOfficeCliBinary(): Promise<string | null> {
  try {
    const detector =
      await import('@openliri/office/doc/detection/OfficeCLIDetector');
    return detector.resolveNativeBinary();
  } catch (err) {
    // @ignore-catch — 运行时解析失败按“未安装”处理，由调用方走原生回退
    logger.warn('OfficeCLI 路径解析失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 检测 officecli 是否可用（与 runOfficeCLI 共用同一绝对路径，不再走 shell）。 */
export async function isOfficeCLIAvailable(): Promise<boolean> {
  const binPath = await resolveOfficeCliBinary();
  if (!binPath) return false;
  try {
    await execFileAsync(binPath, ['--version'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return true;
  } catch {
    // @ignore-catch — 版本探测失败即视为 officecli 不可用，由调用方回退原生
    return false;
  }
}

/** 调用 officecli 子命令（参数数组直传，原生可执行文件，无 shell 转义问题）。 */
export async function runOfficeCLI(
  args: string[]
): Promise<OfficeCliRunResult> {
  const binPath = await resolveOfficeCliBinary();
  if (!binPath) {
    return {
      ok: false,
      error:
        '未找到可用的 officecli 原生可执行文件（.cmd/.bat 脚本 shim 不受支持）',
    };
  }

  logger.info('DocGenerateTool: 调用 officecli', { args: args.slice(0, 4) });

  try {
    const { stdout } = await execFileAsync(binPath, args, {
      encoding: 'utf-8',
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout).trim() };
  } catch (error) {
    const e = error as {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    logger.warn('DocGenerateTool: officecli 调用失败', {
      code: e.code,
      stderr: String(e.stderr ?? '').slice(0, 300),
      error: e.message,
    });

    return {
      ok: false,
      error:
        String(e.stderr ?? '').trim() ||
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
