/**
 * 每轮上下文计量表开关（P0-1，2026-12-28 / issue #1816）
 *
 * **持久化**：`settings.contextMeter`（与 `settings.toolSurface` / `settings.tools` 同一命名空间，
 * 由通用 `GET/PUT /v1/settings/{ns}` 端点读写）。
 *
 * **口径**：缺省 = **关**（合入零行为变更）；只有显式 `true` 才启用。
 * 读取侧归一化（手工编辑 config.json 也走同一口径）：接受布尔值或 `{ enabled: boolean }`，
 * 非法值一次性告警并回落 `false`。
 *
 * **为什么放 infra/config**：读取方跨层（app 的 ReAct 工具循环与 packages/query 的 TAOR 循环
 * 都要读同一开关），放 infra 才能被两者依赖而不产生反向依赖。
 */
import { getLogger } from '@openliri/kernel/loggerFacade';
import { configManager } from './ConfigManager.js';

const logger = getLogger('config:contextMeter');

/** 配置键（`~/.pyapp/config.json` 的 `settings.contextMeter`） */
export const CONTEXT_METER_SETTINGS_KEY = 'settings.contextMeter';

/** 已告警的非法值（一次性，避免每轮刷屏） */
const warnedInvalid = new Set<string>();

/**
 * 归一化任意入参为布尔开关。
 *
 * - `boolean` ⇒ 原值；
 * - `{ enabled: boolean }` ⇒ `enabled`；
 * - 缺省 / `undefined` ⇒ `false`（缺省关，静默）；
 * - 其他 ⇒ 一次性告警并回落 `false`。
 */
export function normalizeContextMeterSetting(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'object' && raw !== null) {
    const enabled = (raw as { enabled?: unknown }).enabled;
    if (typeof enabled === 'boolean') return enabled;
  }
  const rendered = String(raw);
  if (!warnedInvalid.has(rendered)) {
    warnedInvalid.add(rendered);
    logger.warn('settings.contextMeter 取值非法 ⇒ 回退 false', {
      value: rendered,
    });
  }
  return false;
}

/** 读取当前开关（每轮现读 `ConfigManager` 内存缓存 ⇒ 无 IO） */
export function isContextMeterEnabled(): boolean {
  return normalizeContextMeterSetting(
    configManager.getConfigValue(CONTEXT_METER_SETTINGS_KEY)
  );
}

/** 测试辅助：重置一次性告警缓存 */
export function resetContextMeterSettingWarningForTest(): void {
  warnedInvalid.clear();
}
