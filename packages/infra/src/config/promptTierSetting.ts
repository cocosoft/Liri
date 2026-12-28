/**
 * promptTierSetting —— 提示词档位开关（P1-1，2026-12-28 / issue #1819）
 *
 * **持久化**：`settings.promptTier`（`standard | lean`；缺省 `standard` ⇒ 合入零行为变更）。
 * - `standard`：既有 `conversation` 模式（非本地模型），逐字不变；
 * - `lean`（frontier-lean）：在 `conversation` 基础上隐藏行为规定段
 *   （`taskNegotiation` / `pdcaThinking` / `fewShotExamples` / `knowledgeSaveGuide`），
 *   保留边界/契约/项目事实段与检索段（可见性矩阵见 `promptSectionLayers.ts` SECTION_META）。
 * - 本地端点判定（`mode=local`）优先于本开关，内容不变。
 *
 * **不按模型名自动判档**（遵守 `model-usage.md`：禁止按模型名建表）。
 */
import { getLogger } from '@openliri/kernel/loggerFacade';
import { configManager } from './ConfigManager.js';

const logger = getLogger('config:promptTier');

/** 配置键：`settings.promptTier`（或对象 `{ tier: 'standard' | 'lean' }`） */
export const PROMPT_TIER_SETTINGS_KEY = 'settings.promptTier';

export type PromptTier = 'standard' | 'lean';

const warnedInvalid = new Set<string>();

/** 归一化任意入参为档位（缺省/非法 ⇒ `standard`；非法值一次性告警） */
export function normalizePromptTierSetting(raw: unknown): PromptTier {
  if (raw === 'standard' || raw === 'lean') return raw;
  if (raw && typeof raw === 'object') {
    const tier = (raw as { tier?: unknown }).tier;
    if (tier === 'standard' || tier === 'lean') return tier;
  }
  if (raw !== undefined && raw !== null) {
    const rendered = String(raw);
    if (!warnedInvalid.has(rendered)) {
      warnedInvalid.add(rendered);
      logger.warn('settings.promptTier 取值非法 ⇒ 回退 standard', {
        value: rendered,
      });
    }
  }
  return 'standard';
}

/** 读取当前档位（每次现读内存缓存，无 IO） */
export function resolvePromptTier(): PromptTier {
  return normalizePromptTierSetting(
    configManager.getConfigValue(PROMPT_TIER_SETTINGS_KEY)
  );
}

/** 测试辅助：重置一次性告警缓存 */
export function resetPromptTierSettingWarningForTest(): void {
  warnedInvalid.clear();
}
