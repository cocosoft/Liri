/**
 * TAORLoop 构造期配置解析与运行期组件装配（P2 切片 5 / issue #1354）
 *
 * 自 `TAORLoop.ts` 构造函数抽出以守 R04-001 2000 行上限；默认值、初始化顺序与
 * 对象身份逐字保持不变。
 */

import { getRuntimeConfig } from '@openliri/infra/config';
import { resolveContextWindow } from '@openliri/infra/utils/ContextWindowResolver';
import { resolveToolParamNames } from '@openliri/tool/ToolRegistry';
import {
  TokenBudgetController,
  getDefaultTokenBudget,
} from '@modules/tokenBudget';
import { estimateTokens } from '@modules/tokenBudget/tokenizer/TokenEstimator.js';
import { StopHookManager } from '../StopHooks.js';
import { ContextTracker } from '../context/ContextTracker.js';
import { createLoopDetector, type LoopDetector } from '../LoopDetector.js';
import {
  createErrorRecoveryManager,
  type ErrorRecoveryManager,
} from '../ErrorRecoveryManager.js';
import {
  createCircuitBreaker,
  type CircuitBreaker,
} from '../CircuitBreaker.js';
import { createRunLogger, RunLogger } from '../RunLogger.js';
import { createPathGuard, type PathGuard } from '../PathGuard.js';
import {
  createFileIOLoopDetector,
  type FileIOLoopDetector,
} from '../FileIOLoopDetector.js';
import {
  createDailyBudgetManager,
  type DailyBudgetManager,
} from '../DailyBudgetManager.js';
import { createVerifierAgent, type VerifierAgent } from '../VerifierAgent.js';
import * as ckptLifecycle from '../checkpointStorageLifecycle.js';
import type { TAORLoopConfig } from './types.js';

const DEFAULT_TAOR_MAX_TURNS = 300;

export function resolveMaxTurns(config: TAORLoopConfig): number {
  return (
    config.maxTurns ??
    (parseInt(getRuntimeConfig<string>('chat.maxTaorTurns') || '') ||
      DEFAULT_TAOR_MAX_TURNS)
  );
}

/** 构造 `Required<TAORLoopConfig>`，默认值与 TAORLoop 构造函数保持逐项一致 */
export function resolveTaorConfig(
  config: TAORLoopConfig
): Required<TAORLoopConfig> {
  return {
    maxTurns: resolveMaxTurns(config),
    budgetConfig: config.budgetConfig || {},
    sessionId: config.sessionId || '',
    // P1-1 补线：空串表示"不归属角色"（写台账时按 falsy 省略）
    roleId: config.roleId || '',
    enableCheckpoint: config.enableCheckpoint !== false,
    checkpointInterval: config.checkpointInterval || 5,
    checkpointStorage: config.checkpointStorage || ckptLifecycle.createOwned(),
    enableVerifier: config.enableVerifier !== false,
    verifierConfig: config.verifierConfig ?? {},
    verifyStrategy: config.verifyStrategy ?? 'AND',
    verifierModel: config.verifierModel ?? null,
    enableAutoVerify: config.enableAutoVerify ?? false,
    autoVerifyMaxRetries: config.autoVerifyMaxRetries ?? 3,
    // #2466：默认超时覆盖 verifyProject 内部 90s 预算（30s+60s）
    autoVerifyTimeoutMs: config.autoVerifyTimeoutMs ?? 120000,
    steeringMessages: config.steeringMessages ?? [],
  };
}

export interface TaorLoopRuntime {
  tokenBudget: TokenBudgetController;
  stopHookManager: StopHookManager;
  abortController: AbortController;
  contextTracker: ContextTracker;
  loopDetector: LoopDetector;
  errorRecovery: ErrorRecoveryManager;
  circuitBreaker: CircuitBreaker;
  pathGuard: PathGuard;
  fileIOLoopDetector: FileIOLoopDetector;
  dailyBudget: DailyBudgetManager;
  verifier: VerifierAgent;
  runLogger: RunLogger;
}

/** 创建 TAORLoop 运行期组件（顺序/参数与迁移前构造函数一致） */
export function createTaorLoopRuntime(
  taorConfig: Required<TAORLoopConfig>,
  config: TAORLoopConfig
): TaorLoopRuntime {
  const model = taorConfig.budgetConfig.modelName || 'default';
  // 2026-09-26 已修（与流式路径**同批**；两处口径缺一不可）：
  //  ① 量纲：`_observeRound` 现记 provider **真实** `prompt_tokens`（原用 `_estimateTokens`
  //     估算，实测可高估 6× ⇒ 92% 阈值必然误杀长任务）；
  //  ② 窗口：total 原取**价格表**（`getDefaultTokenBudget`，实测 200,000），与
  //     `UnifiedTokenTracker` 的 `resolveContextWindow`（实测 128,000）不一致 ⇒ 阈值线失准。
  // ⚠️ 若将来只回退其一：**只改窗口**会让阈值线从 184k 降到 118k，在估算未修时只会放大误杀。
  const defaultBudget = getDefaultTokenBudget(model);
  const windowTokens = resolveContextWindow(model).tokens;
  // 用户显式配置优先（`budgetConfig.maxTokens`）；否则取与 unified **同源**的真实窗口。
  const totalTokens =
    taorConfig.budgetConfig.maxTokens ||
    (Number.isFinite(windowTokens) && windowTokens > 0
      ? windowTokens
      : defaultBudget.total);
  const tokenBudget = new TokenBudgetController(
    model,
    {
      total: totalTokens,
      remaining: totalTokens,
      maxOutputTokens: taorConfig.budgetConfig.maxOutputTokens,
    },
    totalTokens,
    undefined,
    estimateTokens
  );

  return {
    tokenBudget,
    stopHookManager: new StopHookManager(),
    abortController: new AbortController(),
    contextTracker: new ContextTracker(),
    loopDetector: createLoopDetector(),
    errorRecovery: createErrorRecoveryManager(),
    circuitBreaker: createCircuitBreaker(),
    // Phase 1: 路径安全守卫
    // 2026-09-29：注入运行期注册表派生解析器 ⇒ 覆盖静态名单外的工具（含 MCP 动态工具）
    pathGuard: createPathGuard({
      resolvePathArgKeys: resolveToolParamNames,
    }),
    fileIOLoopDetector: createFileIOLoopDetector(),
    dailyBudget: createDailyBudgetManager(),
    verifier: createVerifierAgent({
      ...config.verifierConfig,
      enabled: config.enableVerifier !== false,
    }),
    runLogger: createRunLogger(),
  };
}
