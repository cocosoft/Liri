/**
 * 暴露面鉴权策略（§6-#11，2026-10-24）
 *
 * 独立成叶子模块：`auth-handlers` 与 `requestIdentity` 双方共用同一判定，
 * 避免 `auth-handlers -> requestIdentity -> auth-handlers` 循环依赖。
 */
import {
  getBuildVariant,
  LOCAL_HTTP_HOST,
  LOCAL_SERVICE_HOST,
} from '@openliri/kernel';
import { configManager } from '@openliri/infra/config';

/**
 * 回环地址集合。
 *
 * IPv4 / 名称形式复用内核单一事实源（`endpoints.ts`），避免散落字面量
 * （`lint:consts` 的「同值 host」棘轮只减不增）；IPv6 两种写法在此补全。
 */
const LOOPBACK_HOSTS = new Set([
  LOCAL_HTTP_HOST,
  LOCAL_SERVICE_HOST,
  '::1',
  '[::1]',
]);

/**
 * 是否属于**对外暴露**部署。
 *
 * 两种来源（任一命中即算暴露）：
 *   - HTTP 绑定地址为**非回环**（`LIRI_HTTP_HOST`，如 Docker 的 `0.0.0.0`）；
 *   - 构建变体为 `headless`（无界面服务端版）。
 *
 * 桌面 / CLI 默认绑定回环地址 ⇒ **恒为 false**（行为零变更）。
 */
export function isExposedDeployment(
  env: NodeJS.ProcessEnv = configManager.envSnapshot()
): boolean {
  if (getBuildVariant() === 'headless') return true;
  const host = env['LIRI_HTTP_HOST']?.trim().toLowerCase() ?? '';
  if (!host) return false;
  return !LOOPBACK_HOSTS.has(host);
}
