/**
 * Token预算控制器 - 增强版
 * 管理token使用预算，防止超出限制
 *
 * 增强功能:
 * - Cache-aware Token 追踪
 * - 上下文分类统计
 * - 多供应商/多模型支持
 *
 * === Phase 2.9 TokenBudget 收敛迁移计划 ===
 *
 * 当前状态（v9.3）:
 *   ┌─ TokenBudgetManager         (services/)  — @deprecated → QueryEngine.ts 使用
 *   ├─ TokenBudgetManagerImpl      (query/)     — @deprecated → ChatManager/TAORLoop 使用
 *   └─ TokenBudgetController      (core/)       — ★ 迁移目标，零活跃调用方
 *
 * 缺失能力（迁移前需补齐）:
 *   1. CJK 感知估算 — 当前仅 chars/4+Rust原生，需集成 ai/tokenizer/TokenEstimator
 *   2. checkDecliningReturn() — query/TokenBudget 独有，检测压缩收益递减
 *   3. graceCall() — query/TokenBudget 独有，紧急追加调用
 *   4. shouldCompact() 阈值 — services/TokenBudgetManager 的 70%/85% 警告体系
 *
 * 迁移路径:
 *   Phase A: 补齐缺失能力 + 单元测试
 *   Phase B: QueryEngine → 切到 TokenBudgetController
 *   Phase C: ChatManager + TAORLoop → 切到 TokenBudgetController
 *   Phase D: 删除 services/TokenBudgetManager + query/TokenBudgetManagerImpl
 */

import { priceManager } from './PriceManager';
import { modelContextCache } from './ModelContextCache';
import {
  calculateCacheAwareUsage,
  getCacheEfficiency,
} from './CacheAwareBudget';
import {
  createContextStatsCollector,
  type ContextStatsCollector,
} from './ContextStatsCollector';
// 台账 S17 根因修复（2026-10-08）：阈值常量改从**叶子模块**引入（成因与验证见 `./thresholds` 头部）。
import { UNIFIED_THRESHOLDS } from './thresholds';
import { IMAGE_TOKEN_ESTIMATE } from './tokenizer/TokenEstimator';
import type { APIProviderType, ContextStats, TokenUsage } from './types';
// 2026-10-01 D-144：原直接 import `@modules/ai/tokenizer/TokenEstimator`（core → app 倒挂）
// ⇒ 改为 **DI**：估算器由调用方注入（见下方 `TokenEstimatorFn`），core 不再依赖上层。
import { getLogger } from '@openliri/kernel/loggerFacade.js';
/** 注入式 token 估算器（DI，2026-10-01 D-144）：core 不依赖上层 `ai/tokenizer` ⇒ 由调用方注入精确实现 */
export type TokenEstimatorFn = (text: string) => number;

const logger = getLogger('tokenBudget:controller');

// === Phase 1a: 统一阈值常量 — 所有方法共享 ===
// 台账 S17 根因修复（2026-10-08）：常量实现已抽到**叶子模块** `./thresholds`（零出向依赖），
// 以打断 `tokenBudget` 的循环初始化（`UnifiedTokenTracker` 顶层求值曾触发 TDZ ⇒ 单跑相关测试必失败）。
// 本处**原样再导出** ⇒ 既有消费者（含 `@modules/tokenBudget/TokenBudgetController` 引用面）零改动。
export { UNIFIED_THRESHOLDS };

/** Phase 2.9: 统一 TokenBudgetStatus 枚举 */
export enum TokenBudgetStatus {
  NORMAL = 'normal',
  WARNING = 'warning',
  CRITICAL = 'critical',
  EXCEEDED = 'exceeded',
}

/** Phase 2.9: 统一 TokenBudgetState 接口（兼容 QueryEngine + TAORLoop） */
export interface TokenBudgetState {
  status: TokenBudgetStatus;
  currentTokens: number;
  maxTokens: number;
  maxOutputTokens: number;
  percentUsed: number;
  isWarning: boolean;
  isCritical: boolean;
  remainingTokens: number;
  remainingOutputTokens: number;
  resetAt: number;
  totalTokensUsed: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalOutputTokensUsed: number;
  messagesProcessed: number;
  shouldCompact: boolean;
  modelName: string;
  warningMessage?: string;
}

export interface TokenBudgetParams {
  total: number;
  remaining: number;
  used?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface CacheAwareTokenUsage extends TokenUsage {
  cacheReadTokens: number;
  cacheCreationTokens: number;
  estimatedCost: number;
}

export class TokenBudgetController {
  private budget: TokenBudgetParams;
  private spent: number = 0;
  private model: string;
  private contextWindow: number;
  private provider: APIProviderType;
  private contextStats: ContextStatsCollector;

  // Phase 2.9: 统一能力
  private totalTokensUsed: number = 0;
  private totalOutputTokensUsed: number = 0;
  private totalCacheReadTokens: number = 0;
  private totalCacheCreationTokens: number = 0;
  private messagesProcessed: number = 0;
  private resetAt: number = Date.now();
  private readonly WARNING_THRESHOLD = UNIFIED_THRESHOLDS.WARNING;
  private readonly CRITICAL_THRESHOLD = UNIFIED_THRESHOLDS.COMPACT_DEEP;
  // Declining return detection
  private recentTurnTokenUsage: number[] = [];
  private readonly DECLINING_RETURN_WINDOW = 3;
  private graceCallsUsed: number = 0;
  private readonly MAX_GRACE_CALLS = 3;

  /** 注入式 token 估算器（DI，2026-10-01 D-144）：未注入时用保守基线 */
  private readonly tokenEstimator?: TokenEstimatorFn;

  constructor(
    model: string,
    budget: TokenBudgetParams,
    contextWindow?: number,
    provider?: APIProviderType,
    tokenEstimator?: TokenEstimatorFn
  ) {
    this.tokenEstimator = tokenEstimator;
    this.model = model;
    this.budget = {
      total: budget.total,
      remaining: budget.remaining,
      used: budget.used || 0,
      maxInputTokens: budget.maxInputTokens,
      maxOutputTokens: budget.maxOutputTokens,
    };
    this.contextWindow = contextWindow || this.getContextWindowForModel(model);
    this.spent = this.budget.used || 0;
    this.provider = provider || this.detectProvider(model);
    this.contextStats = createContextStatsCollector();
  }

  // FIXED CS02: 调用方传入 provider 参数时直接使用；
  // 未传入时回退到 detectProvider (兼容旧调用方)。
  private detectProvider(model: string): APIProviderType {
    const lower = model.toLowerCase();
    if (lower.includes('deepseek')) return 'deepseek';
    if (lower.includes('gpt') || lower.includes('openai')) return 'openai';
    if (lower.includes('bedrock')) return 'bedrock';
    if (lower.includes('vertex')) return 'vertex';
    if (lower.includes('azure')) return 'azure';
    return 'anthropic';
  }

  private getContextWindowForModel(model: string): number {
    const cached = modelContextCache.get(model);
    if (cached) return cached.contextWindow;

    try {
      const priceResult = priceManager.getPriceSync(model);
      return priceResult.contextWindow;
    } catch (err) {
      logger.warn('tokenBudget:getContextWindow failed', {
        error: String(err),
        model,
      });
      return 200_000;
    }
  }

  shouldContinue(): boolean {
    return this.budget.remaining > 0;
  }

  recordUsage(inputTokens: number, outputTokens: number): TokenUsage {
    const totalTokens = inputTokens + outputTokens;
    this.spent += totalTokens;
    this.budget.remaining = Math.max(0, this.budget.total - this.spent);

    if (this.budget.used !== undefined) {
      this.budget.used = this.spent;
    }

    return {
      inputTokens,
      outputTokens,
      totalTokens,
      budgetRemaining: this.budget.remaining,
      budgetPercentage: (this.budget.remaining / this.budget.total) * 100,
    };
  }

  recordCacheAwareUsage(
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number = 0,
    cacheCreationTokens: number = 0
  ): CacheAwareTokenUsage {
    const usage = calculateCacheAwareUsage(
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      this.model
    );

    const totalTokens = inputTokens + outputTokens;
    this.spent += totalTokens;
    this.budget.remaining = Math.max(0, this.budget.total - this.spent);

    if (this.budget.used !== undefined) {
      this.budget.used = this.spent;
    }

    return {
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheCreationTokens: usage.cacheCreationTokens,
      estimatedCost: usage.estimatedCost,
      budgetRemaining: this.budget.remaining,
      budgetPercentage: (this.budget.remaining / this.budget.total) * 100,
    };
  }

  getCacheEfficiencyMetrics(
    cacheReadTokens: number,
    cacheCreationTokens: number
  ) {
    return getCacheEfficiency(cacheReadTokens, cacheCreationTokens, this.model);
  }

  addSystemPromptTokens(tokens: number): void {
    this.contextStats.addSystemPrompt(tokens);
  }

  addToolsTokens(tokens: number): void {
    this.contextStats.addTools(tokens);
  }

  addMemoryFilesTokens(tokens: number): void {
    this.contextStats.addMemoryFiles(tokens);
  }

  addMessageTokens(tokens: number): void {
    this.contextStats.addMessages(tokens);
  }

  addDeferredTokens(tokens: number): void {
    this.contextStats.addDeferred(tokens);
  }

  getContextStats(): ContextStats {
    return this.contextStats.collect(this.model);
  }

  resetContextStats(): void {
    this.contextStats.reset();
  }

  getRemainingBudget(): number {
    return this.budget.remaining;
  }

  getUsedBudget(): number {
    return this.spent;
  }

  getTotalBudget(): number {
    return this.budget.total;
  }

  getBudgetPercentage(): number {
    return (this.budget.remaining / this.budget.total) * 100;
  }

  resetBudget(): void {
    this.spent = 0;
    this.totalTokensUsed = 0;
    this.totalOutputTokensUsed = 0;
    this.messagesProcessed = 0;
    this.recentTurnTokenUsage = [];
    this.graceCallsUsed = 0;
    this.resetAt = Date.now();
    this.budget.remaining = this.budget.total;
    if (this.budget.used !== undefined) {
      this.budget.used = 0;
    }
  }

  getModel(): string {
    return this.model;
  }

  getContextWindow(): number {
    return this.contextWindow;
  }

  getProvider(): APIProviderType {
    return this.provider;
  }

  setBudget(budget: TokenBudgetParams): void {
    this.budget = budget;
    this.spent = this.budget.used || 0;
  }

  getBudgetParams(): TokenBudgetParams {
    return { ...this.budget };
  }

  isBudgetExhausted(): boolean {
    return this.budget.remaining <= 0;
  }

  isBudgetLow(): boolean {
    return this.getBudgetPercentage() < 20;
  }

  isBudgetCritical(): boolean {
    return this.getBudgetPercentage() < 10;
  }

  // ==========================================
  // Phase 2.9: 统一接口（兼容 QueryEngine + ChatManager + TAORLoop）
  // ==========================================

  /** 简单 token 消耗（ChatManager path） */
  consumeTokens(tokens: number): void {
    this.spent += tokens;
    this.totalTokensUsed += tokens;
    this.messagesProcessed++;
    this.budget.remaining = Math.max(0, this.budget.total - this.spent);
  }

  /**
   * 释放/退款已记账的 token（2026-09-26 新增）。
   *
   * 用途：供**按"当前占用"记账**的调用方在**上下文回落**（compaction 替换 messages）时退回差额，
   * 使 `spent` 恒等于"当前占用量"，而不是"历史累计增长量"。
   *
   * **为什么需要**（否则长任务必然被硬停）：`total` 在流式路径就是**模型上下文窗口**
   * （见 `createStreamBudget`），而 `checkBudget` 在 `spent ≥ 92% × total` 即判 `EXCEEDED`。
   * 若记账只增不减，则累计增长**单向逼近**该阈值 ⇒ 与 compaction"压缩后让长会话继续"的
   * 目的自相矛盾（实测：某次长会话在 `iteration 72 / maxIterations 200` 处被终止）。
   *
   * ⚠️ 与 `consumeTokens` 的**刻意差异**：本方法**不动** `totalTokensUsed` /
   * `messagesProcessed` —— 那两个是"真实发生过的生命周期累计用量"，退款不得篡改审计口径。
   */
  releaseTokens(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.spent = Math.max(0, this.spent - tokens);
    this.budget.remaining = Math.max(0, this.budget.total - this.spent);
  }

  /** 输出 token 消耗 */
  consumeOutputTokens(tokens: number): void {
    this.totalOutputTokensUsed += tokens;
  }

  /** 预算状态检查 — 统一到 percentUsed = spent/total 基线 */
  checkBudget(): TokenBudgetStatus {
    const pct = this.budget.total > 0 ? this.spent / this.budget.total : 0;
    let status: TokenBudgetStatus;
    if (this.budget.remaining <= 0) status = TokenBudgetStatus.EXCEEDED;
    else if (pct >= UNIFIED_THRESHOLDS.CRITICAL)
      status = TokenBudgetStatus.EXCEEDED;
    else if (pct >= UNIFIED_THRESHOLDS.COMPACT_DEEP)
      status = TokenBudgetStatus.CRITICAL;
    else if (pct >= UNIFIED_THRESHOLDS.WARNING)
      status = TokenBudgetStatus.WARNING;
    else status = TokenBudgetStatus.NORMAL;
    // P2-1（2026-11-04）：steady-state 降为 debug —— 实测窗口内该单点 **13 060 条全部是 normal**
    // （每次 check 都打，`getCurrentBudgetState()` 内部还会再调一次）。预算压力态
    //（WARNING / CRITICAL / EXCEEDED）仍为 INFO ⇒ 真正要看的信号不降级。
    const payload = {
      status,
      percentUsed: Math.round(pct * 100) / 100,
      spent: this.spent,
      total: this.budget.total,
      model: this.model,
    };
    if (status === TokenBudgetStatus.NORMAL) {
      logger.debug('tokenBudget:checkBudget', payload);
    } else {
      logger.info('tokenBudget:checkBudget', payload);
    }
    return status;
  }

  /** 获取完整预算状态 */
  getCurrentBudgetState(): TokenBudgetState {
    const remaining = this.getRemainingBudget();
    const percentUsed =
      this.budget.total > 0 ? this.spent / this.budget.total : 0;
    const isWarning = remaining / this.budget.total <= this.WARNING_THRESHOLD;
    const isCritical = remaining / this.budget.total <= this.CRITICAL_THRESHOLD;
    const status = this.checkBudget();

    return {
      status,
      currentTokens: this.spent,
      maxTokens: this.budget.total,
      maxOutputTokens:
        this.budget.maxOutputTokens ?? Math.floor(this.budget.total * 0.2),
      percentUsed,
      isWarning,
      isCritical,
      remainingTokens: remaining,
      remainingOutputTokens: Math.max(
        0,
        (this.budget.maxOutputTokens ?? 0) - this.totalOutputTokensUsed
      ),
      resetAt: this.resetAt,
      totalTokensUsed: this.totalTokensUsed,
      totalCacheReadTokens: this.totalCacheReadTokens,
      totalCacheCreationTokens: this.totalCacheCreationTokens,
      totalOutputTokensUsed: this.totalOutputTokensUsed,
      messagesProcessed: this.messagesProcessed,
      shouldCompact: isWarning || isCritical,
      modelName: this.model,
    };
  }

  /** 更新模型 */
  setModel(modelName: string): void {
    this.model = modelName;
    this.provider = this.detectProvider(modelName);
    this.contextWindow = this.getContextWindowForModel(modelName);
  }

  /** 估算消息 token */
  estimateMessageTokens(content: string): number {
    if (this.tokenEstimator) return this.tokenEstimator(content);
    // 未注入时的保守基线（4 字符 ≈ 1 token）；上层注入精确实现后即走注入分支
    return Math.ceil(content.length / 4);
  }

  /** 是否可以发送消息 */
  canSendMessage(content: string): boolean {
    const estimated = this.estimateMessageTokens(content);
    return estimated <= this.budget.remaining;
  }

  /** 是否可以输出指定 token */
  canSendOutput(tokens: number): boolean {
    return (
      tokens <= (this.budget.maxOutputTokens ?? 0) - this.totalOutputTokensUsed
    );
  }

  /** 压缩等级（0=无需, 1=轻度, 2=中度, 3=重度）— 统一使用 UNIFIED_THRESHOLDS */
  getCompressionLevel(): 0 | 1 | 2 | 3 {
    const pct = this.budget.total > 0 ? this.spent / this.budget.total : 0;
    if (pct >= UNIFIED_THRESHOLDS.COMPACT_DEEP) return 3; // 85%→重度（原 90%）
    if (pct >= UNIFIED_THRESHOLDS.COMPACT_MEDIUM) return 2; // 70%→中度
    if (pct >= UNIFIED_THRESHOLDS.COMPACT_LIGHT) return 1; // 50%→轻度
    return 0;
  }

  /** 获取模型名 */
  getModelName(): string {
    return this.model;
  }

  /** Phase 3: 递减回报检测 */
  checkDecliningReturn(): {
    isDeclining: boolean;
    consecutiveLowTurns: number;
  } {
    let consecutiveLowTurns = 0;
    for (let i = this.recentTurnTokenUsage.length - 1; i >= 0; i--) {
      if (this.recentTurnTokenUsage[i] < 100) {
        consecutiveLowTurns++;
      } else {
        break;
      }
    }
    return {
      isDeclining: consecutiveLowTurns >= this.DECLINING_RETURN_WINDOW,
      consecutiveLowTurns,
    };
  }

  /** 是否允许 grace call */
  canUseGraceCall(): boolean {
    return this.graceCallsUsed < this.MAX_GRACE_CALLS;
  }

  /** 使用一次 grace call */
  useGraceCall(): void {
    this.graceCallsUsed++;
  }
}

export function getContextWindowForModel(model: string): number {
  const cached = modelContextCache.get(model);
  if (cached) return cached.contextWindow;

  try {
    const priceResult = priceManager.getPriceSync(model);
    return priceResult.contextWindow;
  } catch (err) {
    logger.warn('tokenBudget:getContextWindowForModel failed', {
      error: String(err),
      model,
    });
    return 200_000;
  }
}

export function getEffectiveContextWindow(
  model: string,
  reservedOutputTokens: number = 20000
): number {
  const contextWindow = getContextWindowForModel(model);
  return Math.max(0, contextWindow - reservedOutputTokens);
}

export function getDefaultTokenBudget(model: string): TokenBudgetParams {
  const contextWindow = getContextWindowForModel(model);
  return {
    total: contextWindow,
    remaining: contextWindow,
    used: 0,
    maxInputTokens: Math.floor(contextWindow * 0.8),
    maxOutputTokens: Math.floor(contextWindow * 0.2),
  };
}

/**
 * 保守 token 估算（字符数 / 4）。
 *
 * 2026-11-13（P1 拆包）：原 `lazyInitNative()` 分支**从未执行**（变量初始化为 `null`，
 * 守卫却判 `=== undefined`），且其 `require('../../../native')` 相对路径从
 * `app/src/tokenBudget/` 解析到不存在的仓库根 `native/`（真实绑定在 `app/native`）。
 * 迁入 `packages/tokenBudget` 后该相对路径还会构成包逃逸（R13）⇒ 删除死分支，
 * 行为与"未注入 native 估算器"时逐字一致。
 */
export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokenCount(message: unknown): number {
  const doCount = (text: string): number => Math.ceil(text.length / 4);
  const isImage = (part: unknown): boolean => {
    if (typeof part !== 'object' || part === null) return false;
    const p = part as Record<string, unknown>;
    return (
      p.type === 'image_url' || p.type === 'image' || p.type === 'input_image'
    );
  };

  if (typeof message === 'string') {
    return doCount(message);
  }

  const msg = message as Record<string, unknown>;
  let total = 0;
  if (typeof msg.content === 'string') {
    total += doCount(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      const p = part as Record<string, unknown> | null;
      if (p && typeof p.text === 'string') total += doCount(p.text);
      else if (isImage(p)) total += IMAGE_TOKEN_ESTIMATE;
    }
  }
  if (Array.isArray(msg.multimodal)) {
    total +=
      (msg.multimodal as unknown[]).filter(isImage).length *
      IMAGE_TOKEN_ESTIMATE;
  }
  if (Array.isArray(msg.toolResultImages)) {
    total += (msg.toolResultImages as unknown[]).length * IMAGE_TOKEN_ESTIMATE;
  }
  return total;
}
