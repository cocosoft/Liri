// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * LLM 成本预算控制器 — KnowledgeLLMBudget
 *
 * 日/小时 token 预算管理，支持自动降级（超出预算时调用方拒绝发起 LLM 调用）。
 * 预算配置通过环境变量覆盖（经 configManager）：
 *   KNOWLEDGE_LLM_DAILY_BUDGET=100000
 *   KNOWLEDGE_LLM_HOURLY_BUDGET=20000
 *
 * 状态落盘到用户数据目录 knowledge-llm-budget.json，跨重启保留当日/当小时用量（R08-001）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { getRuntimeConfig } from '@openliri/infra/config';
import { resolveDataSubDir } from '@openliri/infra/environment';

const logger = getLogger('knowledge:llmBudget');

interface HourlyTracker {
  hour: number; // Unix hour (floor)
  used: number;
}

interface BudgetState {
  dailyUsed: number;
  dailyResetDay: number;
  hourlyHour: number;
  hourlyUsed: number;
}

function normalizeBudget(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function normalizeTokens(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

export class KnowledgeLLMBudget {
  private dailyBudget: number;
  private hourlyBudget: number;
  private perCallWarningThreshold: number;
  dailyUsed: number = 0;
  private dailyResetDay: number = -1;
  private hourlyTracker: HourlyTracker = { hour: -1, used: 0 };
  private readonly statePath: string;

  constructor(dailyBudget?: number, hourlyBudget?: number, statePath?: string) {
    const envDaily = parseInt(
      getRuntimeConfig<string>('knowledge.llmDailyBudget') ?? '100000',
      10
    );
    const envHourly = parseInt(
      getRuntimeConfig<string>('knowledge.llmHourlyBudget') ?? '20000',
      10
    );
    this.dailyBudget = normalizeBudget(dailyBudget ?? envDaily, 100000);
    this.hourlyBudget = normalizeBudget(hourlyBudget ?? envHourly, 20000);
    this.perCallWarningThreshold = 500;
    this.statePath =
      statePath ?? join(resolveDataSubDir(''), 'knowledge-llm-budget.json');
    this.loadState();
    this.resetIfNeeded();
  }

  /** 检查是否有剩余预算 */
  hasRemaining(): boolean {
    this.resetIfNeeded();
    return (
      this.dailyUsed < this.dailyBudget &&
      this.hourlyTracker.used < this.hourlyBudget
    );
  }

  /** 消费 token 并持久化用量 */
  consume(tokens: number, source: string): void {
    this.resetIfNeeded();
    const usedTokens = normalizeTokens(tokens);
    this.dailyUsed += usedTokens;
    this.hourlyTracker.used += usedTokens;

    if (usedTokens > this.perCallWarningThreshold) {
      logger.warn('LLM 调用消耗较高', { source, tokens: usedTokens });
    }

    if (!this.hasRemaining()) {
      logger.warn('LLM 预算耗尽，将降级到本地方案', {
        dailyUsed: this.dailyUsed,
        dailyBudget: this.dailyBudget,
        hourlyUsed: this.hourlyTracker.used,
        hourlyBudget: this.hourlyBudget,
      });
    }
    this.persistState();
  }

  /** 预估消耗（不实际消费） */
  estimate(tokens: number): { allowed: boolean; remainingDaily: number } {
    this.resetIfNeeded();
    const tokensUsed = normalizeTokens(tokens);
    // issue #2214：同时受日预算与小时预算约束
    return {
      allowed:
        this.dailyUsed + tokensUsed <= this.dailyBudget &&
        this.hourlyTracker.used + tokensUsed <= this.hourlyBudget,
      remainingDaily: this.dailyBudget - this.dailyUsed,
    };
  }

  /** 使用率百分比 (0-100) */
  usagePercent(): number {
    this.resetIfNeeded();
    return Math.min(100, Math.round((this.dailyUsed / this.dailyBudget) * 100));
  }

  private resetIfNeeded(): void {
    const nowHour = Math.floor(Date.now() / 3600000);
    const nowDay = Math.floor(Date.now() / 86400000);

    if (this.dailyResetDay !== nowDay) {
      this.dailyUsed = 0;
      this.dailyResetDay = nowDay;
    }

    if (this.hourlyTracker.hour !== nowHour) {
      this.hourlyTracker = { hour: nowHour, used: 0 };
    }
  }

  private loadState(): void {
    try {
      if (!existsSync(this.statePath)) return;
      const raw = JSON.parse(
        readFileSync(this.statePath, 'utf-8')
      ) as Partial<BudgetState>;
      if (typeof raw.dailyUsed === 'number' && Number.isFinite(raw.dailyUsed)) {
        this.dailyUsed = Math.max(0, raw.dailyUsed);
      }
      if (typeof raw.dailyResetDay === 'number') {
        this.dailyResetDay = raw.dailyResetDay;
      }
      if (
        typeof raw.hourlyHour === 'number' &&
        typeof raw.hourlyUsed === 'number' &&
        Number.isFinite(raw.hourlyUsed)
      ) {
        this.hourlyTracker = {
          hour: raw.hourlyHour,
          used: Math.max(0, raw.hourlyUsed),
        };
      }
    } catch (err) {
      logger.debug('读取 LLM 预算状态失败，按零用量启动', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private persistState(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(
        this.statePath,
        JSON.stringify({
          dailyUsed: this.dailyUsed,
          dailyResetDay: this.dailyResetDay,
          hourlyHour: this.hourlyTracker.hour,
          hourlyUsed: this.hourlyTracker.used,
        }),
        'utf-8'
      );
    } catch (err) {
      logger.warn('LLM 预算状态持久化失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

let defaultBudget: KnowledgeLLMBudget | null = null;

/** 默认知识库 LLM 预算单例 */
export function getKnowledgeLLMBudget(): KnowledgeLLMBudget {
  if (!defaultBudget) {
    defaultBudget = new KnowledgeLLMBudget();
  }
  return defaultBudget;
}
