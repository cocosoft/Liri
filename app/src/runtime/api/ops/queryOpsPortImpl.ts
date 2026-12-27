/**
 * QueryOpsPort 实现（原 DomainSnapshotOps.getQueryOpsPort 迁入 + P1-2 切片 5 扩展）
 *
 * 目的：
 * - infrastructure 的 daily-budget / session-continue / session-recovery 三个 handler
 *   不再动态导入 `@modules/query`；
 * - 原 domainSnapshotOps 的动态边迁到本文件（P1-2 切片 13 后 tenantPurge 已迁至入口层，
 *   本文件成为 runtime -> query 的唯一动态文件）；
 * - 当前文件动态导入 `@modules/query` 属既有 sanctioned `runtime -> query` 缝。
 */

import type {
  BudgetSuspendEntryDto,
  ContinueSuspendedOutcomeDto,
  DailyBudgetConfigSnapshotDto,
  ModelPricingDto,
  QueryOpsPort,
  RecoveryCandidateDto,
  ResearchOrchestrationConfigDto,
} from '@openliri/service/runtime/api/queryOpsPorts';

async function queryModule() {
  return import('@modules/query');
}

type QueryModule = Awaited<ReturnType<typeof queryModule>>;
type DailyBudget = ReturnType<QueryModule['getDailyBudget']>;

/** 供前端渲染的日预算快照（与 daily-budget-handlers 原 `budgetSnapshot` 逐字对齐） */
function budgetSnapshot(budget: DailyBudget): Record<string, unknown> {
  const state = budget.getMode();
  const cfg = budget.getConfigSnapshot();
  const usd = budget.getUsdState();
  return {
    date: budget.currentDate(),
    mode: state.mode,
    unit: state.unit,
    used: state.used,
    todayUsed: state.todayUsed,
    tokenLimit: cfg.dailyLimit,
    projectedUsed: state.projectedUsed,
    dailyLimit: state.dailyLimit,
    percentUsed: state.percentUsed,
    remaining: state.remaining,
    warningThreshold: cfg.warningThreshold,
    lockThreshold: cfg.lockThreshold,
    killSwitch: budget.isKillSwitchEnabled(),
    relief: budget.getRelief(),
    debt: budget.getDebtTokens(),
    usedUsd: usd.usedUsd,
    debtUsd: usd.debtUsd,
    limitUsd: usd.limitUsd ?? null,
  };
}

export function createQueryOpsPort(): QueryOpsPort {
  return {
    getToolStats: async () =>
      (await queryModule()).getQueryLogStore().getToolStats(),
    getErrorStats: async () =>
      (await queryModule()).getQueryLogStore().getErrorStats(),

    // ---- `query` 域静态面（2026-09-30 台账 D-117；A7 2026-10-01 改经装配点）----
    runCompetitiveOrchestration: async (
      description: string,
      signal: AbortSignal,
      config: ResearchOrchestrationConfigDto
    ) => {
      const { runResearchOrchestration } = await queryModule();
      return runResearchOrchestration(description, signal, config);
    },
    listOrchestrationPatterns: async () =>
      (await queryModule()).listPatternCatalog(),
    exportPatternCatalogSnapshot: async () =>
      (await queryModule()).writePatternCatalogSnapshot(),

    // ---- 2026-12-27（P1-2 切片 5）：日预算 / 挂起续跑 / 恢复候选 ----
    getDailyBudgetSnapshot: async () => {
      const budget = (await queryModule()).getDailyBudget();
      return budgetSnapshot(budget);
    },
    applyDailyBudgetRelief: async (input, targetSessionId) => {
      const budget = (await queryModule()).getDailyBudget();
      const relief = budget.applyRelief(
        input as Parameters<typeof budget.applyRelief>[0],
        targetSessionId
      );
      return { snapshot: budgetSnapshot(budget), relief };
    },
    clearDailyBudgetRelief: async () => {
      const budget = (await queryModule()).getDailyBudget();
      budget.clearRelief();
      return budgetSnapshot(budget);
    },
    updateDailyBudgetConfig: async (input) => {
      const budget = (await queryModule()).getDailyBudget();
      budget.applyConfig({
        ...(input.dailyLimit !== undefined
          ? { dailyLimit: input.dailyLimit }
          : {}),
        ...(input.warningThreshold !== undefined
          ? { warningThreshold: input.warningThreshold }
          : {}),
        ...(input.lockThreshold !== undefined
          ? { lockThreshold: input.lockThreshold }
          : {}),
      });
      if (input.limitUsdPatch !== undefined) {
        budget.setLimitUsd(input.limitUsdPatch);
      }
      const cfg = budget.getConfigSnapshot();
      const config: DailyBudgetConfigSnapshotDto = {
        dailyLimit: cfg.dailyLimit,
        warningThreshold: cfg.warningThreshold,
        lockThreshold: cfg.lockThreshold,
      };
      return { snapshot: budgetSnapshot(budget), config };
    },
    resetDailyBudget: async () => {
      const budget = (await queryModule()).getDailyBudget();
      budget.reset();
      return budgetSnapshot(budget);
    },
    setDailyBudgetKillSwitch: async (enabled) => {
      const budget = (await queryModule()).getDailyBudget();
      if (enabled) budget.enableKillSwitch();
      else budget.disableKillSwitch();
      return budgetSnapshot(budget);
    },
    listBudgetSuspends: async () => {
      const { getBudgetSuspendCoordinator } = await queryModule();
      return getBudgetSuspendCoordinator().list() as unknown as BudgetSuspendEntryDto[];
    },
    continueSuspendedSession: async (sessionId, resume) => {
      const query = await queryModule();
      return query.continueSuspendedSession(
        query.getBudgetSuspendCoordinator(),
        resume,
        sessionId
      ) as unknown as ContinueSuspendedOutcomeDto;
    },
    isValidDailyLimit: async (value) =>
      (await queryModule()).isValidDailyLimit(value),
    isValidDailyLimitUsd: async (value) =>
      (await queryModule()).isValidDailyLimitUsd(value),
    isValidBudgetRatio: async (value) =>
      (await queryModule()).isValidBudgetRatio(value),
    getDailyBudgetConfigKeys: async () => {
      const query = await queryModule();
      return {
        tokenKey: query.DAILY_BUDGET_CONFIG_KEY,
        usdKey: query.DAILY_BUDGET_USD_CONFIG_KEY,
      };
    },
    resolveModelPricing: async (model) =>
      (await queryModule()).resolveModelPricing(
        model
      ) as unknown as ModelPricingDto,
    estimateTurnCostUsd: async (model, usage) =>
      (await queryModule()).estimateTurnCostUsd(
        model,
        usage
      ) as unknown as Record<string, unknown>,
    scanPendingResumeCandidates: async () => {
      const { resumeManager } =
        await import('@modules/query/ResumeManager.js');
      return (await resumeManager.scanPending()) as unknown as RecoveryCandidateDto[];
    },
  };
}
