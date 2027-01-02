/**
 * PowerShell 可执行程序解析（Windows 优先 pwsh，缺失则回落系统自带 powershell.exe）。
 *
 * 真机 `session_mydnpwea4a1c326f5a`：本机未安装 PowerShell 7（无 `pwsh`），
 * PowerShellTool 把 program 硬编码为 `pwsh` ⇒ 沙箱 helper `CreateProcessAsUser`
 * 报 `GetLastError=2`，UI 误显示为「写隔离未就绪」。解析顺序：
 *   1. PATH 中的 pwsh（PowerShell 7）；
 *   2. `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（Windows 5.1）；
 *   3. PATH 中的 powershell。
 * 都找不到返回 `powershell.exe`，由子进程失败并如实归因为「程序不存在」。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

type EnvSnapshot = Record<string, string | undefined>;

function findInPath(
  command: string,
  env: EnvSnapshot,
  platform: NodeJS.Platform
): string | null {
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  if (!pathValue) return null;
  const separator = platform === 'win32' ? ';' : ':';
  const extensions =
    platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const rawDir of pathValue.split(separator)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = join(dir, `${command}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export interface ResolvePowerShellExecutableOptions {
  env?: EnvSnapshot;
  platform?: NodeJS.Platform;
}

export function resolvePowerShellExecutable(
  options: ResolvePowerShellExecutableOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return 'pwsh';
  const env = options.env ?? readUtilEnvSnapshot();

  const fromPath = findInPath('pwsh', env, platform);
  if (fromPath) return fromPath;

  const systemRoot = (
    env['SystemRoot'] ??
    env['SYSTEMROOT'] ??
    env['windir'] ??
    env['WINDIR'] ??
    'C:\\Windows'
  ).trim();
  const builtin = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  if (existsSync(builtin)) return builtin;

  return findInPath('powershell', env, platform) ?? 'powershell.exe';
}
