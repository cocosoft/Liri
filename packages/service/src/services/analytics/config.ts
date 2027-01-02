/**
 * 分析服务配置
 *
 * 提供分析功能的启用/禁用检查逻辑。
 * 参考 CC源码 cc_code/backend/services/analytics/config.ts
 */

import { getRuntimeConfig, configManager } from '@openliri/infra/config';

export function isAnalyticsDisabled(): boolean {
  return (
    configManager.env('NODE_ENV') === 'test' ||
    getRuntimeConfig<string>('analytics.disabled') === 'true' ||
    getRuntimeConfig<string>('telemetry.disabled') === 'true'
  );
}

export function isFeedbackSurveyDisabled(): boolean {
  return (
    configManager.env('NODE_ENV') === 'test' ||
    getRuntimeConfig<string>('analytics.telemetryDisabled') === 'true'
  );
}
