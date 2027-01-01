// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * featureGate.ts — 用户可配的功能开关解析（2026-11-03）
 *
 * 背景（与 AlwaysOn 死开关同源）：`kernel#feature()` 只读 **env → 构建变体 → 静态默认**，
 * 不看用户配置；而设置页写的是 `config.features.<key>` ⇒ 仅靠 `feature()` 的门控在桌面版
 * 永远打不开（用户在设置里开了也没用）。
 *
 * 本模块是**用户可配门控的唯一解析入口**：优先级 = env（运维/灰度）> 用户设置 > `feature()`。
 * 只有登记在 `USER_FEATURE_CONFIG_KEYS`（`@openliri/infra/config/featureGateKeys`）的开关才读配置；
 * 其余开关逐字走 `feature()`（零行为变化）。
 *
 * ⚠️ 生效时机：调用方**每轮/每次请求**重新解析（不缓存），所以设置页改动立即生效，无需重启。
 *
 * 分层：本文件属 app 层（`query`），只依赖 core 的 `feature` 与 infra 的 `configManager`。
 */
import { feature } from '@openliri/kernel';
import type { FeatureFlag } from '@openliri/kernel';
import {
  USER_FEATURE_CONFIG_KEYS,
  getUserFeatureConfigKey,
  readUserFeatureConfigValue,
} from '@openliri/infra/config/featureGateKeys';

/**
 * 用户可配的开关 ↔ 配置键映射**唯一登记点**已下沉到 infra
 * （`@openliri/infra/config/featureGateKeys`），供 query 与能力注册表共用。
 */

/** 用户设置的读取器（测试可注入） */
export type UserFeatureReader = (flag: FeatureFlag) => boolean | undefined;

export { getUserFeatureConfigKey } from '@openliri/infra/config/featureGateKeys';

/** 默认读取器：只认已登记开关的布尔值；缺失 / 非布尔 ⇒ `undefined`（不干预） */
function readUserFeatureValue(flag: FeatureFlag): boolean | undefined {
  return readUserFeatureConfigValue(flag);
}

/**
 * 解析功能开关（用户可配版）。
 *
 * 优先级：`FEATURE_<name>` env（显式运维控制，最高）> 用户设置（仅已登记开关）> `feature()`。
 *
 * @param flag 功能开关名
 * @param readUserValue 用户设置读取器（测试注入；缺省读 `config.features`）
 */
export function resolveFeatureGate(
  flag: FeatureFlag,
  readUserValue: UserFeatureReader = readUserFeatureValue
): boolean {
  // env 已显式指定 ⇒ 不读用户设置（与 AlwaysOn 同口径：运维/灰度优先）
  if (process.env[`FEATURE_${flag}`] !== undefined) return feature(flag);
  // 准入点是**登记表**：未登记的开关不读用户设置（注入 reader 也不能绕过，零行为变化）
  if (!USER_FEATURE_CONFIG_KEYS[flag]) return feature(flag);
  const userValue = readUserValue(flag);
  if (userValue !== undefined) return userValue;
  return feature(flag);
}

/**
 * 解析「**默认关**、仅显式开启才生效」的开关（2026-11-21，browser / computer use）。
 *
 * 与 {@link resolveFeatureGate} 的唯一差别：**不读 `feature()` 的变体/静态默认**。
 * 动机（方案 D5）：这两个工具属高风险 GUI 能力，必须"默认关、用户显式开启"；
 * 而 coding 变体矩阵历史上把 `BROWSER` 设为 true（当时工具被归档，等于无效配置）——
 * 若沿用 `feature()`，开发/编码构建里会**默认可见**，与验收"关闭 flag ⇒ 不含该工具"冲突。
 *
 * 优先级：`FEATURE_<name>` env > 用户设置 > **false**（无变体默认）。
 */
export function resolveOptInFeatureGate(
  flag: FeatureFlag,
  readUserValue: UserFeatureReader = readUserFeatureValue
): boolean {
  const env = process.env[`FEATURE_${flag}`];
  if (env !== undefined) return env === 'true' || env === '1';
  return readUserValue(flag) === true;
}
