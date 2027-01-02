/**
 * B1+：渠道 DM 策略兜底开关（单点出口）
 *
 * 背景：`setupChannels` 对未显式声明 `security.dmPolicy` 的插件曾兜底 `'open'`
 * （允许任意发送者）。A1/B1 安全默认收紧后，统一改为可配置兜底：
 *   - 默认 `'allowlist'`（未配置 allowFrom 即拒绝入站）；
 *   - 兼容期可显式 `LIRI_DM_POLICY_FALLBACK=open|pairing|allowlist` 覆盖。
 *
 * 只读 `configManager`，不复用 `process.env`（遵循仓内环境变量访问口径）。
 */
import { getRuntimeConfig } from '@openliri/infra/config';
import type { DmPolicy } from '@modules/channels/types';

export const DEFAULT_DM_POLICY_FALLBACK: DmPolicy = 'allowlist';

const VALID_DM_POLICIES: readonly DmPolicy[] = ['open', 'pairing', 'allowlist'];

/** 解析兼容期兜底策略（非法/缺省 ⇒ allowlist） */
export function resolveDmPolicyFallback(): DmPolicy {
  const raw = getRuntimeConfig<string>('channels.dmPolicyFallback')
    ?.trim()
    .toLowerCase();
  if (raw && (VALID_DM_POLICIES as readonly string[]).includes(raw)) {
    return raw as DmPolicy;
  }
  return DEFAULT_DM_POLICY_FALLBACK;
}

/**
 * 解析渠道生效 DM 策略：插件显式声明优先，否则走兜底开关
 */
export function resolveChannelDmPolicy(plugin: {
  security?: { dmPolicy?: DmPolicy };
}): DmPolicy {
  return plugin.security?.dmPolicy ?? resolveDmPolicyFallback();
}
