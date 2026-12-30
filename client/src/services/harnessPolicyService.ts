/**
 * harnessPolicyService —— Freehand 对标开关的前端读写服务
 *
 * 覆盖后端已落地的 4 个设置命名空间（通用 `GET/PUT /v1/settings/{ns}`）：
 * - `promptTier`（P1-1 / #1819）：`standard | lean`
 * - `contextMeter`（P0-1 / #1816）：每轮上下文计量表开关
 * - `modelCompaction`（P0-2 / #1817）：模型主动压缩开关
 * - `shellTimeout`（P0-3 / #1818）：`{ defaultTimeoutMs, maxTimeoutMs }`
 *
 * 归一化口径与后端 `packages/infra/src/config/*Setting.ts` / `shellTimeoutPolicy.ts` 对齐：
 * 读取侧兼容后端定义的字符串/对象/布尔形态；读取失败向上抛出，不回落默认值（防止以默认值覆盖真实配置）。
 */
import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";

export type PromptTier = "standard" | "lean";

export interface ShellTimeoutPolicy {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
}

export interface HarnessPolicy {
  promptTier: PromptTier;
  contextMeter: boolean;
  modelCompaction: boolean;
  shellTimeout: ShellTimeoutPolicy;
}

/** 与后端 `toolLimits.ts` 常量同值（1s / 60s / 300s / 24h） */
export const HARNESS_TIMEOUT_LIMITS = {
  minMs: 1_000,
  defaultDefaultMs: 60_000,
  defaultMaxMs: 300_000,
  absoluteMaxMs: 86_400_000,
} as const;

interface SettingsResponse {
  namespace?: string;
  value?: unknown;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 归一化提示词档位：`'standard' | 'lean'` 或 `{ tier }`；缺省/非法回落 `standard` */
export function normalizePromptTierValue(raw: unknown): PromptTier {
  if (raw === "standard" || raw === "lean") return raw;
  if (raw && typeof raw === "object") {
    const tier = (raw as { tier?: unknown }).tier;
    if (tier === "standard" || tier === "lean") return tier;
  }
  return "standard";
}

/** 归一化布尔开关：`boolean` 或 `{ enabled }`；缺省/非法回落 `false` */
export function normalizeBoolSettingValue(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw && typeof raw === "object") {
    const enabled = (raw as { enabled?: unknown }).enabled;
    if (typeof enabled === "boolean") return enabled;
  }
  return false;
}

/**
 * 归一化命令超时策略（与后端 `normalizeShellTimeoutPolicy` 同口径）：
 * - 缺省：default 60s / max 300s；
 * - 单数字：视为 `maxTimeoutMs`；
 * - 对象：按字段读取；
 * - max 夹在 `[minMs, absoluteMaxMs]`，default 夹在 `[minMs, max]`。
 */
export function normalizeShellTimeoutValue(raw: unknown): ShellTimeoutPolicy {
  let defaultTimeoutMs: number = HARNESS_TIMEOUT_LIMITS.defaultDefaultMs;
  let maxTimeoutMs: number = HARNESS_TIMEOUT_LIMITS.defaultMaxMs;
  if (typeof raw === "number") {
    if (Number.isFinite(raw) && raw > 0) maxTimeoutMs = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as {
      defaultTimeoutMs?: unknown;
      maxTimeoutMs?: unknown;
    };
    if (
      typeof obj.maxTimeoutMs === "number" &&
      Number.isFinite(obj.maxTimeoutMs) &&
      obj.maxTimeoutMs > 0
    ) {
      maxTimeoutMs = obj.maxTimeoutMs;
    }
    if (
      typeof obj.defaultTimeoutMs === "number" &&
      Number.isFinite(obj.defaultTimeoutMs) &&
      obj.defaultTimeoutMs > 0
    ) {
      defaultTimeoutMs = obj.defaultTimeoutMs;
    }
  }
  const clampedMax = clampInt(
    maxTimeoutMs,
    HARNESS_TIMEOUT_LIMITS.minMs,
    HARNESS_TIMEOUT_LIMITS.absoluteMaxMs,
  );
  const clampedDefault = clampInt(
    defaultTimeoutMs,
    HARNESS_TIMEOUT_LIMITS.minMs,
    clampedMax,
  );
  return { defaultTimeoutMs: clampedDefault, maxTimeoutMs: clampedMax };
}

export type ShellTimeoutValidationError = "min" | "max" | "defaultExceedsMax";

/** 前端保存前校验（后端仍会夹取；这里只拦截明显非法的表单输入） */
export function validateShellTimeoutPolicy(
  policy: ShellTimeoutPolicy,
): ShellTimeoutValidationError | null {
  const { defaultTimeoutMs, maxTimeoutMs } = policy;
  if (!Number.isFinite(defaultTimeoutMs) || !Number.isFinite(maxTimeoutMs)) {
    return "min";
  }
  if (
    defaultTimeoutMs < HARNESS_TIMEOUT_LIMITS.minMs ||
    maxTimeoutMs < HARNESS_TIMEOUT_LIMITS.minMs
  ) {
    return "min";
  }
  if (maxTimeoutMs > HARNESS_TIMEOUT_LIMITS.absoluteMaxMs) {
    return "max";
  }
  if (defaultTimeoutMs > maxTimeoutMs) {
    return "defaultExceedsMax";
  }
  return null;
}

async function getNamespace(path: string): Promise<unknown> {
  const res = await http.get<SettingsResponse>(path);
  return res?.value;
}

export const harnessPolicyService = {
  /** 并发读取 4 个命名空间；任一失败向上抛出（由调用方展示错误态） */
  get: async (): Promise<HarnessPolicy> => {
    const [promptTier, contextMeter, modelCompaction, shellTimeout] =
      await Promise.all([
        getNamespace(ENDPOINTS.settings.promptTier),
        getNamespace(ENDPOINTS.settings.contextMeter),
        getNamespace(ENDPOINTS.settings.modelCompaction),
        getNamespace(ENDPOINTS.settings.shellTimeout),
      ]);
    return {
      promptTier: normalizePromptTierValue(promptTier),
      contextMeter: normalizeBoolSettingValue(contextMeter),
      modelCompaction: normalizeBoolSettingValue(modelCompaction),
      shellTimeout: normalizeShellTimeoutValue(shellTimeout),
    };
  },

  /**
   * 写入 4 个命名空间（后端归一化器接受 `{ tier }` / `{ enabled }` / 对象形态）。
   * 顺序写入：任一步失败即抛出，不显示“已保存”。
   */
  save: async (policy: HarnessPolicy): Promise<void> => {
    // #2131：写入前快照旧值，任一步失败时回滚已成功的命名空间，避免部分落盘
    let previous: HarnessPolicy | null = null;
    try {
      const [promptTier, contextMeter, modelCompaction, shellTimeout] =
        await Promise.all([
          getNamespace(ENDPOINTS.settings.promptTier),
          getNamespace(ENDPOINTS.settings.contextMeter),
          getNamespace(ENDPOINTS.settings.modelCompaction),
          getNamespace(ENDPOINTS.settings.shellTimeout),
        ]);
      previous = {
        promptTier: normalizePromptTierValue(promptTier),
        contextMeter: normalizeBoolSettingValue(contextMeter),
        modelCompaction: normalizeBoolSettingValue(modelCompaction),
        shellTimeout: normalizeShellTimeoutValue(shellTimeout),
      };
    } catch {
      previous = null;
    }

    const writeNamespace = async (key: keyof HarnessPolicy, target: HarnessPolicy) => {
      if (key === 'promptTier') {
        await http.put(ENDPOINTS.settings.promptTier, { tier: target.promptTier });
      } else if (key === 'contextMeter') {
        await http.put(ENDPOINTS.settings.contextMeter, {
          enabled: target.contextMeter,
        });
      } else if (key === 'modelCompaction') {
        await http.put(ENDPOINTS.settings.modelCompaction, {
          enabled: target.modelCompaction,
        });
      } else {
        await http.put(ENDPOINTS.settings.shellTimeout, {
          defaultTimeoutMs: target.shellTimeout.defaultTimeoutMs,
          maxTimeoutMs: target.shellTimeout.maxTimeoutMs,
        });
      }
    };

    const applied: Array<keyof HarnessPolicy> = [];
    const order: Array<keyof HarnessPolicy> = [
      'promptTier',
      'contextMeter',
      'modelCompaction',
      'shellTimeout',
    ];
    try {
      for (const key of order) {
        await writeNamespace(key, policy);
        applied.push(key);
      }
    } catch (err) {
      if (previous) {
        for (const key of [...applied].reverse()) {
          try {
            await writeNamespace(key, previous);
          } catch {
            // 回滚尽力而为，不覆盖原始保存错误
          }
        }
      }
      if (err instanceof Error && !err.message.includes('rollback')) {
        const suffix = applied.length
          ? ` (已回滚 ${applied.join(', ')})`
          : '';
        err.message = `${err.message}${applied.length ? suffix : ''}`;
      }
      throw err;
    }
  },
};
