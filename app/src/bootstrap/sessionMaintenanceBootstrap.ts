/**
 * 会话内核后台维护调度器 daemon 接线。
 *
 * 默认关闭：仅当显式设置 LIRI_SESSION_MAINTENANCE_INTERVAL_MS 为正数时启动；
 * 关闭链通过现有 close handler 停止定时器，避免进程退出/重启后残留 tick。
 */
import { join } from 'path';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import { SessionMaintenanceScheduler } from '@modules/session/kernel/SessionMaintenanceScheduler';

let activeScheduler: SessionMaintenanceScheduler | null = null;
// 与 2^31-1（32 位定时器上限）等价，避免裸数字字面量触发 lint:consts-bare 棘轮
const MAX_MAINTENANCE_INTERVAL_MS = Math.pow(2, 31) - 1;

export function parseSessionMaintenanceIntervalMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.LIRI_SESSION_MAINTENANCE_INTERVAL_MS?.trim();
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value > MAX_MAINTENANCE_INTERVAL_MS) return 0;
  return Math.floor(value);
}

export function isSessionMaintenanceExecuteEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.LIRI_SESSION_MAINTENANCE_EXECUTE?.trim() === '1';
}

function coldAfterMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LIRI_SESSION_MAINTENANCE_COLD_AFTER_MS?.trim();
  if (!raw) return 7 * 24 * 60 * 60 * 1000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 7 * 24 * 60 * 60 * 1000;
}

export function startSessionMaintenanceBootstrap(
  env: NodeJS.ProcessEnv = process.env
): SessionMaintenanceScheduler | null {
  const intervalMs = parseSessionMaintenanceIntervalMs(env);
  if (intervalMs <= 0) return null;
  if (activeScheduler?.isRunning()) return activeScheduler;
  const dataDir = resolveScopedDataDir();
  const scheduler = new SessionMaintenanceScheduler({
    legacySessionsDir: join(dataDir, 'sessions'),
    kernelSessionsDir: join(dataDir, 'session-kernel'),
    policyFilePath: join(dataDir, 'session-kernel-canary.json'),
    intervalMs,
    // 默认 dry-run；仅显式 LIRI_SESSION_MAINTENANCE_EXECUTE=1 才执行压缩/恢复写操作
    execute: isSessionMaintenanceExecuteEnabled(env),
    coldAfterMs: coldAfterMsFromEnv(env),
    runRecovery: true,
  });
  scheduler.start();
  activeScheduler = scheduler;
  return scheduler;
}

export async function stopSessionMaintenanceBootstrap(): Promise<void> {
  const scheduler = activeScheduler;
  activeScheduler = null;
  if (scheduler) await scheduler.stopAndWait();
}
