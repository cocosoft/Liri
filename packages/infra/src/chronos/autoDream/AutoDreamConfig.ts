/**
 * AutoDream配置模块
 * 用于检查自动内存整合是否启用
 */

import { getRuntimeConfig } from '@openliri/infra/config';

interface AutoDreamConfig {
  enabled: boolean;
  minHours: number;
  minSessions: number;
}

const DEFAULT_CONFIG: AutoDreamConfig = {
  enabled: true,
  minHours: 4, // 原 24 小时，降低以更快生成梦境
  minSessions: 2, // 原 5 个会话，降低门槛
};

let cachedConfig: AutoDreamConfig | null = null;

export function getAutoDreamConfig(): AutoDreamConfig {
  if (cachedConfig !== null) {
    return cachedConfig;
  }

  const envEnabled = getRuntimeConfig<string>('memory.autoDream.enabled');
  const enabled =
    envEnabled !== undefined ? envEnabled === 'true' : DEFAULT_CONFIG.enabled;

  const envMinHours = getRuntimeConfig<string>('memory.autoDream.minHours');
  const minHours = envMinHours
    ? parseInt(envMinHours, 10)
    : DEFAULT_CONFIG.minHours;

  const envMinSessions = getRuntimeConfig<string>('memory.autoDream.minSessions');
  const minSessions = envMinSessions
    ? parseInt(envMinSessions, 10)
    : DEFAULT_CONFIG.minSessions;

  cachedConfig = {
    enabled,
    minHours:
      Number.isFinite(minHours) && minHours > 0
        ? minHours
        : DEFAULT_CONFIG.minHours,
    minSessions:
      Number.isFinite(minSessions) && minSessions > 0
        ? minSessions
        : DEFAULT_CONFIG.minSessions,
  };

  return cachedConfig;
}

export function isAutoDreamEnabled(): boolean {
  return getAutoDreamConfig().enabled;
}

export function resetAutoDreamConfigCache(): void {
  cachedConfig = null;
}
