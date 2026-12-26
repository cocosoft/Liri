/**
 * 防止系统休眠
 * 在语音录制期间阻止系统进入休眠状态
 * 支持 macOS (caffeinate) / Linux (systemd-inhibit) / Windows (SetThreadExecutionState)
 * */

import type { ChildProcess } from 'child_process';
import { getSpawnImpl } from '@openliri/infra/utils/spawnPort';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('services:voice:preventSleep');

const SLEEP_INHIBIT_TIMEOUT_SECONDS = 300;
const RESTART_INTERVAL_MS = 4 * 60 * 1000;
/** ES_CONTINUOUS | ES_SYSTEM_REQUIRED */
const WINDOWS_ES_FLAGS = 0x80000000 | 0x00000001;

export interface SleepInhibitorSpec {
  command: string;
  args: string[];
}

let inhibitorProcess: ChildProcess | null = null;
let restartInterval: ReturnType<typeof setInterval> | null = null;
let refCount = 0;

/**
 * 构造当前平台防休眠命令（纯函数，便于跨平台测试）
 */
export function buildSleepInhibitorSpec(
  platform: string = process.platform,
  timeoutSeconds: number = SLEEP_INHIBIT_TIMEOUT_SECONDS
): SleepInhibitorSpec | null {
  if (platform === 'darwin') {
    return {
      command: 'caffeinate',
      args: ['-dim', '-t', String(timeoutSeconds)],
    };
  }
  if (platform === 'linux') {
    return {
      command: 'systemd-inhibit',
      args: [
        '--what=idle:sleep',
        '--who=Liri',
        '--why=Voice recording',
        '--mode=block',
        'sleep',
        String(timeoutSeconds),
      ],
    };
  }
  if (platform === 'win32') {
    const script = [
      "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class LiriNativeSleep { [DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags); }'",
      `[void][LiriNativeSleep]::SetThreadExecutionState([uint32]${WINDOWS_ES_FLAGS})`,
      `Start-Sleep -Seconds ${timeoutSeconds}`,
    ].join('; ');
    return {
      command: 'powershell',
      args: ['-NoProfile', '-NonInteractive', '-Command', script],
    };
  }
  return null;
}

/**
 * 增加引用计数并开始防止休眠
 */
export function startPreventSleep(): void {
  refCount++;

  if (refCount === 1) {
    spawnSleepInhibitor();
    startRestartInterval();
  }
}

/**
 * 减少引用计数并允许休眠
 */
export function stopPreventSleep(): void {
  if (refCount > 0) {
    refCount--;
  }

  if (refCount === 0) {
    stopRestartInterval();
    killSleepInhibitor();
  }
}

/**
 * 强制停止防止休眠
 */
export function forceStopPreventSleep(): void {
  refCount = 0;
  stopRestartInterval();
  killSleepInhibitor();
}

function startRestartInterval(): void {
  if (buildSleepInhibitorSpec() === null) {
    return;
  }

  if (restartInterval !== null) {
    return;
  }

  restartInterval = setInterval(() => {
    if (refCount > 0) {
      killSleepInhibitor();
      spawnSleepInhibitor();
    }
  }, RESTART_INTERVAL_MS);

  restartInterval.unref();
}

function stopRestartInterval(): void {
  if (restartInterval !== null) {
    clearInterval(restartInterval);
    restartInterval = null;
  }
}

function spawnSleepInhibitor(): void {
  const spec = buildSleepInhibitorSpec();
  if (!spec) return;

  try {
    inhibitorProcess = getSpawnImpl()(spec.command, spec.args, {
      stdio: 'ignore',
      windowsHide: true,
    });

    inhibitorProcess.unref();

    inhibitorProcess.on('error', (err) => {
      logger.warn('防休眠进程启动失败', {
        platform: process.platform,
        error: String(err),
      });
      inhibitorProcess = null;
    });
  } catch (err) {
    inhibitorProcess = null;
    logger.warn('防休眠进程启动异常', {
      platform: process.platform,
      error: String(err),
    });
  }
}

function killSleepInhibitor(): void {
  if (inhibitorProcess) {
    try {
      inhibitorProcess.kill('SIGTERM');
    } catch (err) {
      // ignore

      handleError(err, {
        module: 'services:voice',
        action: 'stopSleepInhibitor',
      });
    }
    inhibitorProcess = null;
  }
}
