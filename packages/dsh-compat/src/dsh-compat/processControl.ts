/** 跨平台进程树终止（Windows 用 taskkill /T /F；POSIX 用进程组信号）。 */

import { spawn } from 'node:child_process';

function runTaskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => resolve());
    killer.on('close', () => resolve());
  });
}

export async function terminateProcessTree(
  pid: number,
  mode: 'graceful' | 'force' = 'force'
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await runTaskkill(pid);
    return;
  }
  const signal = mode === 'force' ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // 进程组不存在或已退出时回退到单进程信号
  }
  try {
    process.kill(pid, signal);
  } catch {
    // 已退出：幂等处理
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
