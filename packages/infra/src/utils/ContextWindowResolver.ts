/**
 * 上下文窗口解析器（Phase 2 + P2 DB 动态读取增强 + P1-7 渐进降级探测）
 * 对标 openclaw resolveContextWindowInfo() + PilotDeck 溢出恢复
 *       + hermes-agent 6级降级探测链 + parse_context_limit_from_error
 *
 * 多层 fallback 解析模型上下文窗口大小：
 *   1. DB model_registry 动态读取（context_window 字段，唯一事实来源）
 *   2. 1M 启发式检测
 *   3. 默认 200K
 * 说明：context_window 为模型注册数据（DB model_registry），代码不维护硬编码模型名表。
 */
import { getLogger } from '@openliri/kernel/loggerFacade';
import { Database } from '@openliri/infra/external';
import { resolveTenantDbPath } from '@openliri/infra/environment';
// 租户库 §8-#14 A2：窗口缓存按 `<owner>\0<model>` 分桶（无请求作用域 ⇒ `local:local`）
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
// 2026-10-01 B14b（甲′）：原静态导入 app 层 `@modules/ai` 的 ModelRegistry（同步路径读取）
// ⇒ 改为本文件自持的 **infra 级缓存**，由 `ModelRegistry` 在装载/刷新模型时**同步推入**
// （DB 仍为唯一事实来源）。本站是该文件唯一的 app 层耦合点，解除后本文件 app-free，可落 infra。
// 推入发生在内存映射变更的同一时刻（非异步预热）⇒ 与"同步读注册表"语义等价、零竞态。
//   写入方 ai(app) --static--> 本文件(infra)  ← app -> infra 合法
//   读取方 本文件自身（`resolveContextWindow` 同步路径）
// 2026-10-01 合并说明：原独立文件 `utils/ModelWindowCache.ts` 仅 36 行（触发 R06-009-1 同目录
// 碎片下限告警），且其唯一读取方即本文件 ⇒ 依规则建议**并入本文件**，消除碎片告警。

/** 模型 → 上下文窗口（tokens）映射，零依赖纯 Map（不含任何模型名/供应商名硬编码）。 */
const modelWindows = new Map<string, number>();

/**
 * 模型引用别名（Q2，2026-11-30）：`<owner>\0<alias>` → `canonical` 模型名。
 *
 * 用途：`session.metadata.model` 可能存 `model_registry.id`（UUID）而非 `model_id`，
 * 窗口解析据此把 UUID 归一到模型名，避免落默认窗口（128K 模型按 200K 算 ⇒ 压缩过晚）。
 */
const modelAliases = new Map<string, string>();

/**
 * 缓存键：`<owner>\0<model>`（租户库 §8-#14 A2）。
 *
 * 模型目录已按**用户**隔离（`model_registry.owner_key`），窗口缓存若仍按模型名共享，
 * 同租户两用户的同名模型会互相覆盖 ⇒ 必须一起分桶。无请求作用域时键为 `local:local`。
 */
function windowKey(model: string): string {
  return `${getRequestPrincipalKey()}\u0000${model}`;
}

/** 写入/覆盖某模型的上下文窗口（tokens）。非正数忽略，避免污染缓存。 */
export function setModelWindow(model: string, tokens: number): void {
  if (!model || !(tokens > 0)) return;
  modelWindows.set(windowKey(model), tokens);
}

/** 读取某模型的上下文窗口；未命中返回 undefined（由调用方走既有回落链）。 */
export function getModelWindow(model: string): number | undefined {
  const direct = modelWindows.get(windowKey(model));
  if (direct !== undefined) return direct;
  // Q2（2026-11-30）：模型**行 id（UUID）→ model_id** 的别名回退。
  // 真机 `session_mx1oo7p87e3cdfc741`：`session.metadata.model` 存的是 `model_registry.id`，
  // 而窗口缓存/DB 查询都以 `model_id` 为键 ⇒ 直接查必然落空、压缩按默认窗口算。
  const canonical = modelAliases.get(windowKey(model));
  return canonical ? modelWindows.get(windowKey(canonical)) : undefined;
}

/**
 * 注册"模型引用别名"（Q2，2026-11-30）：`alias`（如 `model_registry.id` 的 UUID）→ `canonical`
 * （`model_id`）。
 *
 * 与窗口缓存同样按所有者分桶（避免同租户同名/同 id 串号）。
 */
export function registerModelWindowAlias(
  alias: string,
  canonical: string
): void {
  if (!alias || !canonical || alias === canonical) return;
  modelAliases.set(windowKey(alias), canonical);
}

/**
 * 清除某所有者的窗口缓存（退出登录 / 删租户时由写入方 `ModelRegistry` 的 closer 调用）。
 *
 * 窗口缓存按 `<owner>\0<model>` 分桶 ⇒ 没有回收就会随用户数无限增长；且过期窗口会在
 * 同一用户下次登录时**覆盖读**（新写入覆盖旧值），故必须显式摘除而非依赖覆盖。
 *
 * @returns 实际删除的键数（供门禁断言）
 */
export function clearModelWindowsForOwner(ownerKey: string): number {
  const prefix = `${ownerKey}\u0000`;
  let removed = 0;
  for (const key of modelWindows.keys()) {
    if (!key.startsWith(prefix)) continue;
    modelWindows.delete(key);
    removed += 1;
  }
  // Q2：别名同样按所有者分桶 ⇒ 一并回收（否则登出后别名仍指向已失效缓存）
  for (const key of modelAliases.keys()) {
    if (!key.startsWith(prefix)) continue;
    modelAliases.delete(key);
  }
  return removed;
}

const logger = getLogger('context:window');

/** 默认 fallback 上下文窗口（tokens） */
const DEFAULT_CONTEXT_WINDOW = 200_000;

/** P1-7: 最小上下文门槛（低于此值直接拒绝） */
const MINIMUM_CONTEXT_LENGTH = 64_000;

/** P1-7: 运行时降级探测层级（从大到小依次尝试） */
const CONTEXT_PROBE_TIERS = [
  256_000, 128_000, 64_000, 32_000, 16_000, 8_000,
] as const;

/** 1M 上下文关键词（启发式，非供应商特定）
 * #12 修复：移除 '2.0'（子串过于宽泛，未来 qwen-2.0/claude-2.0 等都会被误判为 1M）；
 * 保留带明确 1M 语义的 '1m' 与 '1.5-pro'。模型真实窗口以 DB model_registry 为准。 */
const ONE_M_CONTEXT_KEYWORDS = ['1m', '1.5-pro'] as const;

export interface ContextWindowInfo {
  tokens: number;
  source: 'known_model' | 'config' | 'default' | 'db';
}

/**
 * 从 DB model_registry 表读取上下文窗口（动态路径）
 * 如果 DB 有 model_registry 表且指定模型的 context_window 字段有值，则优先使用
 */
async function resolveFromDB(model: string): Promise<number | null> {
  // 租户级库（基础设施专项 §6.1）：随请求身份解析（本地身份 ⇒ 共享 app.db，零变更）；
  // 该函数在**每次**调用时新开连接并立即读取，不缓存连接 ⇒ 无共享字段换连接的竞态。
  let db: Database | null = null;
  try {
    db = new Database(resolveTenantDbPath());
    const select = (
      sql: string,
      params: string[]
    ): Promise<{ context_window?: number } | undefined> =>
      new Promise((resolve) => {
        db!.get(
          sql,
          params,
          (err: Error | null, row: { context_window?: number } | undefined) =>
            resolve(err ? undefined : row)
        );
      });
    // Q2（2026-11-30）：同时接受 `model_id`（模型名）与 `id`（`model_registry` 行 UUID）——
    // 会话元数据存在存 UUID 的历史形态，只按模型名匹配会静默落默认窗口。
    // 旧/精简库可能没有 `id` 列（如分区测试的最小表）⇒ 回退到只按模型名查询（行为不变）。
    let row = await select(
      'SELECT context_window FROM model_registry WHERE (model_id = ? OR id = ?) AND context_window IS NOT NULL AND context_window > 0 LIMIT 1',
      [model, model]
    );
    if (!row) {
      row = await select(
        'SELECT context_window FROM model_registry WHERE model_id = ? AND context_window IS NOT NULL AND context_window > 0 LIMIT 1',
        [model]
      );
    }
    if (row?.context_window) return row.context_window;
  } catch {
    // @ignore-catch: DB unavailable, fallback
  } finally {
    // 每次调用都新开连接 ⇒ **必须**在这里关掉：否则每解析一次上下文窗口就泄漏一个
    // 分区 `app.db` 句柄（Windows 上还会让删租户目录 `blocked`）。
    try {
      db?.close();
    } catch {
      // 已关闭 / 关闭中：忽略
    }
  }
  return null;
}

/**
 * 解析模型上下文窗口大小（异步，DB 优先）
 * 优先级：DB model_registry → known model → 1M 启发式 → config override → default
 */
export async function resolveContextWindowAsync(
  model: string,
  configOverride?: number
): Promise<ContextWindowInfo> {
  // 0. 尝试从 DB 读取
  const dbWindow = await resolveFromDB(model);
  if (dbWindow) {
    return { tokens: configOverride ?? dbWindow, source: 'db' };
  }

  return resolveContextWindow(model, configOverride);
}

/**
 * 解析模型上下文窗口大小（同步，不含 DB 查询）
 * 优先级：config override → DB 运行时缓存（model_registry 事实来源） → 1M 启发式 → default
 * 注：模型级 context_window 以 DB model_registry 为事实来源（resolveContextWindowAsync）；
 * 同步路径通过 ModelRegistry 内存缓存读取同一来源，避免本地 GGUF 等模型回落默认值导致请求超限。
 */
export function resolveContextWindow(
  model: string,
  configOverride?: number
): ContextWindowInfo {
  // 1. 显式配置覆盖优先
  if (configOverride) {
    return { tokens: configOverride, source: 'config' };
  }

  // 2. 模型窗口缓存（infra；由 ModelRegistry 装载/刷新时同步推入；DB 唯一事实来源）
  const dbWindow = getModelWindow(model);
  if (dbWindow && dbWindow > 0) {
    return { tokens: dbWindow, source: 'db' };
  }

  // 3. 1M context 启发式检测（模型名含 1m 关键词）
  const normalized = model.toLowerCase();
  if (ONE_M_CONTEXT_KEYWORDS.some((k) => normalized.includes(k))) {
    return { tokens: 1_000_000, source: 'known_model' };
  }

  return { tokens: DEFAULT_CONTEXT_WINDOW, source: 'default' };
}

/**
 * 计算有效上下文窗口（预留输出 tokens）
 */
export function getEffectiveContextWindow(
  model: string,
  reservedOutputTokens: number = 20_000
): number {
  const { tokens } = resolveContextWindow(model);
  return Math.max(tokens * 0.95 - reservedOutputTokens, 0);
}

// ============================================================
// P1-7: 运行时降级探测
// 对标 hermes-agent CONTEXT_PROBE_TIERS + parse_context_limit_from_error
// ============================================================

/**
 * P1-7: 从 API 错误响应中提取实际上下文限制
 */
export function parseContextOverflowSignal(
  errorMessage: string
): number | null {
  if (!errorMessage) return null;
  const anthropicMatch = /(\d+)\s+maximum|maximum of (\d+)/i.exec(errorMessage);
  if (anthropicMatch) {
    const limit = parseInt(anthropicMatch[1] || anthropicMatch[2], 10);
    if (limit > 0) return limit;
  }
  const openaiMatch = /maximum context length is (\d+)/i.exec(errorMessage);
  if (openaiMatch) return parseInt(openaiMatch[1], 10);
  // llama.cpp 本地服务错误：request (15408 tokens) exceeds the available context size (4096 tokens)
  // 或 request exceeds the available context size (4096 tokens)
  const llamacppMatch =
    /exceeds the available context size \(?\s*(\d+)\s*tokens?\)?/i.exec(
      errorMessage
    );
  if (llamacppMatch) return parseInt(llamacppMatch[1], 10);
  if (/context_length_exceeded|prompt_too_long/i.test(errorMessage)) {
    return -1; // signal: overflow occurred, no exact number
  }
  return null;
}

/**
 * 从 llama.cpp 400 错误中提取真实输入 token 数（n_prompt_tokens）
 * 格式: request (15408 tokens) exceeds the available context size (4096 tokens)
 * 用于与发送前估算对比，量化 estimateMessagesTokens 偏差（校准 calibrationFactor 的依据）。
 */
export function parsePromptTokensFromError(
  errorMessage: string
): number | null {
  if (!errorMessage) return null;
  const match = /request\s*\(\s*(\d[\d,]*)\s*tokens?\)/i.exec(errorMessage);
  if (match) return parseInt(match[1].replace(/,/g, ''), 10);
  return null;
}

export function isOutputCapError(errorMessage: string): boolean {
  return /output.*(?:too|exceed|cap|maximum)/i.test(errorMessage);
}

/**
 * 被动校准已上移 app（`context/window/calibrateContextWindow.ts`，2026-10-31）：
 * 该函数读 `ModelRegistry` 并写 `model_registry`，属模型目录的领域动作，留在 infra 只能靠
 * 动态导入 app 层（R00-003 盲区）。本文件因此保持 app-free（零上层依赖）。
 */

export function getNextDegradationTier(currentTokens: number): number | null {
  const tiers = [...CONTEXT_PROBE_TIERS].sort((a, b) => b - a);
  for (const tier of tiers) {
    if (tier < currentTokens && tier >= MINIMUM_CONTEXT_LENGTH) return tier;
  }
  return null;
}

export function validateMinimumContext(model: string, tokens: number): boolean {
  if (tokens < MINIMUM_CONTEXT_LENGTH) {
    logger.warn('context_window:below_minimum', { model, tokens });
    return false;
  }
  return true;
}

export function applyDegradationProbe(
  model: string,
  errorMessage: string,
  currentTokens: number
): { tokens: number; degraded: boolean; reason: string } {
  const parsedLimit = parseContextOverflowSignal(errorMessage);
  if (parsedLimit && parsedLimit > 0 && parsedLimit >= MINIMUM_CONTEXT_LENGTH) {
    return {
      tokens: parsedLimit,
      degraded: true,
      reason: `API reported: ${parsedLimit}`,
    };
  }
  const nextTier = getNextDegradationTier(currentTokens);
  if (nextTier) {
    return {
      tokens: nextTier,
      degraded: true,
      reason: `Probe tier: ${nextTier}`,
    };
  }
  return {
    tokens: DEFAULT_CONTEXT_WINDOW,
    degraded: true,
    reason: 'Exhausted, using default',
  };
}

// ============================================================
// 溢出恢复策略
// ============================================================

/**
 * 渐进式溢出恢复策略
 * 对标 PilotDeck ContextOverflowRecovery: 50% → 25% → give_up
 */
export interface RecoveryDecision {
  action: 'truncate_head_and_retry' | 'strip_images_and_truncate' | 'give_up';
  keepRatio: number;
}

export function decideOverflowRecovery(attemptCount: number): RecoveryDecision {
  switch (attemptCount) {
    case 1:
      return { action: 'truncate_head_and_retry', keepRatio: 0.5 };
    case 2:
      return { action: 'strip_images_and_truncate', keepRatio: 0.25 };
    default:
      logger.warn('overflow_recovery:exhausted', { attemptCount });
      return { action: 'give_up', keepRatio: 0 };
  }
}
