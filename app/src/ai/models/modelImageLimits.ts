/**
 * modelImageLimits — 模型级视觉图片请求预算（对齐 DSH imagePixelBudget / imageMaxBytes）。
 *
 * 读取模型元数据覆盖配置 `models.overrides.<modelId>.imagePixelBudget` /
 * `.imageMaxBytes`；未配置或非法时回落到全局 VISION_IMAGE_* 默认上限。
 * 配置只用于收紧（Math.min），不能突破全局安全上限。
 */
import { configManager } from '@openliri/infra/config';
import {
  VISION_IMAGE_MAX_BYTES,
  VISION_IMAGE_MAX_PIXELS,
  VISION_IMAGE_MAX_SIDE,
} from '@openliri/infra/constants/mediaLimits';

export interface ModelImageLimits {
  maxPixels: number;
  maxBytes: number;
  maxSide: number;
  /** 是否读取到了有效的模型级覆盖值 */
  configured: boolean;
}

export interface ParsedModelImageLimits {
  maxPixels?: number;
  maxBytes?: number;
}

function parsePositiveInt(value: unknown): number | undefined {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(num) || num < 1) return undefined;
  return Math.floor(num);
}

/** 纯函数：从模型覆盖对象解析图片预算（非法/空值忽略） */
export function parseModelImageLimits(raw: unknown): ParsedModelImageLimits {
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const maxPixels = parsePositiveInt(record.imagePixelBudget);
  const maxBytes = parsePositiveInt(record.imageMaxBytes);
  return {
    ...(maxPixels !== undefined ? { maxPixels } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  };
}

/**
 * 从全局配置中解析指定模型的图片预算覆盖对象。
 *
 * `/v1/config` 经 `ConfigManager.setConfigValue()` 写入的是**扁平键**
 * （`models.overrides.<modelId>.imagePixelBudget`），而历史/手工配置可能是嵌套对象
 * （`models.overrides[modelId]`）⇒ 优先收集扁平键，未命中再回退嵌套对象。
 */
export function resolveModelImageOverride(
  globalConfig: Record<string, unknown> | null | undefined,
  modelId: string | undefined
): unknown {
  if (!globalConfig || !modelId) return undefined;

  // 写入端经 encodeURIComponent(modelId) 生成 config 键（如 qwen3-vl:latest →
  // qwen3-vl%3Alatest）；兼容原始与编码两种形态的扁平键。
  const ids = Array.from(new Set([modelId, encodeURIComponent(modelId)]));
  const prefixes = ids.map((id) => `models.overrides.${id}.`);
  const flat: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(globalConfig)) {
    const prefix = prefixes.find((p) => key.startsWith(p));
    if (prefix) {
      flat[key.slice(prefix.length)] = value;
    }
  }
  if (Object.keys(flat).length > 0) return flat;

  const overrides = (
    globalConfig as {
      models?: { overrides?: Record<string, unknown> };
    }
  ).models?.overrides;
  if (!overrides) return undefined;
  for (const id of ids) {
    const nested = overrides[id];
    if (nested && typeof nested === 'object') return nested;
  }
  return undefined;
}

function readOverrideRecord(modelId: string): unknown {
  try {
    const globalConfig = configManager.getGlobalConfig() as unknown as Record<
      string,
      unknown
    >;
    return resolveModelImageOverride(globalConfig, modelId);
  } catch {
    // @ignore-catch — 读取配置失败按未配置处理
  }
  return undefined;
}

/** 收集指定模型在全局配置中的扁平 override 键（原始与 URL 编码两种形态） */
export function collectModelOverrideKeys(
  globalConfig: Record<string, unknown> | null | undefined,
  modelId: string | undefined
): string[] {
  if (!globalConfig || !modelId) return [];
  const ids = Array.from(new Set([modelId, encodeURIComponent(modelId)]));
  return Object.keys(globalConfig).filter((key) =>
    ids.some((id) => {
      const exact = `models.overrides.${id}`;
      return key === exact || key.startsWith(`${exact}.`);
    })
  );
}

/**
 * 清理模型专属的图片预算 override（扁平 raw/encoded 键 + 历史嵌套对象形态）。
 * 删除模型后调用，避免残留配置被之后重新添加的同名模型继承。
 */
export function clearModelImageOverride(modelId: string | undefined): number {
  if (!modelId) return 0;
  let removed = 0;
  configManager.mutateConfigFile((draft) => {
    const record = draft as unknown as Record<string, unknown>;
    for (const key of collectModelOverrideKeys(record, modelId)) {
      delete record[key];
      removed++;
    }
    const ids = Array.from(new Set([modelId, encodeURIComponent(modelId)]));
    const overrides = (
      record.models as { overrides?: Record<string, unknown> } | undefined
    )?.overrides;
    if (overrides) {
      for (const id of ids) {
        if (Object.prototype.hasOwnProperty.call(overrides, id)) {
          delete overrides[id];
          removed++;
        }
      }
    }
  });
  return removed;
}

/** 解析指定模型的图片预算；未配置/读取失败时返回全局默认值 */
export function getModelImageLimits(
  modelId: string | undefined
): ModelImageLimits {
  const defaults: ModelImageLimits = {
    maxPixels: VISION_IMAGE_MAX_PIXELS,
    maxBytes: VISION_IMAGE_MAX_BYTES,
    maxSide: VISION_IMAGE_MAX_SIDE,
    configured: false,
  };
  if (!modelId) return defaults;
  const parsed = parseModelImageLimits(readOverrideRecord(modelId));
  const hasPixels = parsed.maxPixels !== undefined;
  const hasBytes = parsed.maxBytes !== undefined;
  return {
    maxPixels: hasPixels
      ? Math.min(VISION_IMAGE_MAX_PIXELS, parsed.maxPixels!)
      : defaults.maxPixels,
    maxBytes: hasBytes
      ? Math.min(VISION_IMAGE_MAX_BYTES, parsed.maxBytes!)
      : defaults.maxBytes,
    maxSide: defaults.maxSide,
    configured: hasPixels || hasBytes,
  };
}
