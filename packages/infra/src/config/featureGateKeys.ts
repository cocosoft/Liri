// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * featureGateKeys.ts — 用户可配功能开关 ↔ 配置键映射（唯一登记点，infra 层）
 *
 * 分层说明：`packages/query/featureGate.ts` 与 `packages/infra/config` 下的
 * 编排能力注册表都需要这组映射；下沉到 infra 避免 app 层 ↔ service 层互相引用。
 */

import type { FeatureFlag } from '@openliri/kernel';
import { configManager } from './ConfigManager.js';

/** 设置页「功能开关」在配置里的节名（`PUT /v1/config/features`） */
export const USER_FEATURE_CONFIG_SECTION = 'features';

/**
 * 用户可配的开关 ↔ 配置键（**唯一登记点**）。
 *
 * 新增一项 = 设置页加一个 Toggle + 在此登记一行；未登记 ⇒ 该开关仍只认 env / 变体 / 默认。
 */
export const USER_FEATURE_CONFIG_KEYS: Readonly<
  Partial<Record<FeatureFlag, string>>
> = {
  SELF_VERIFY_PATTERN: 'selfVerifyPattern',
  COMPETITIVE_STRATEGY: 'competitiveStrategy',
  TOOL_DISCLOSURE_STRICT: 'toolDisclosureStrict',
  SWARM_VERIFY_RETRY: 'swarmVerifyRetry',
  PLAN_STARTUP_RESUME: 'planStartupResume',
  PLAN_SYSTEM_RESUME: 'planSystemResume',
  GOAL_STARTUP_RESUME: 'goalStartupResume',
  BROWSER: 'browser',
  COMPUTER_USE: 'computerUse',
  TOOL_PACK_MEDIA_IMAGE: 'toolPackMediaImage',
  TOOL_PACK_MEDIA_VIDEO: 'toolPackMediaVideo',
  TOOL_PACK_MEDIA_AUDIO: 'toolPackMediaAudio',
  TOOL_PACK_DOC_EXTRA: 'toolPackDocExtra',
  TOOL_PACK_COLLAB: 'toolPackCollab',
  TOOL_PACK_SCHEDULE: 'toolPackSchedule',
  TOOL_PACK_WORKSPACE: 'toolPackWorkspace',
  TOOL_PACK_SYSTEM_EXTRA: 'toolPackSystemExtra',
  TOOL_PACK_DESKTOP: 'toolPackDesktop',
  TOOL_PACK_KNOWLEDGE: 'toolPackKnowledge',
  TOOL_PACK_WEB: 'toolPackWeb',
  TOOL_PACK_CODE: 'toolPackCode',
};

/** 查询某开关是否登记为用户可配（配置键名；未登记 ⇒ undefined） */
export function getUserFeatureConfigKey(
  flag: FeatureFlag
): string | undefined {
  return USER_FEATURE_CONFIG_KEYS[flag];
}

/** 读用户设置里的开关值（只认已登记开关的布尔值；缺失/非布尔 ⇒ undefined） */
export function readUserFeatureConfigValue(
  flag: FeatureFlag
): boolean | undefined {
  const key = USER_FEATURE_CONFIG_KEYS[flag];
  if (!key) return undefined;
  const section = configManager.getConfigValue(USER_FEATURE_CONFIG_SECTION) as
    | Record<string, unknown>
    | undefined;
  const value = section?.[key];
  return typeof value === 'boolean' ? value : undefined;
}
