// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * SmartRouter — 智能路由主决策管线
 *
 * 职责：运行时智能决策管线，通过 LLM Judge 动态判断请求复杂度，
 *       分配不同 tier 的模型处理。持有 ModelRouter 实例作为无配置时的兜底。
 *
 * 五层决策：
 * 1. 开关检测：用户关闭 → 直通 ModelRouter（fallbackToModelRouter）
 * 2. 快速通道：SimpleQA / 规则引擎命中 → 直接返回（零 token 消耗）
 * 3. 会话黏性：同 session 已有决策 → 复用上次 tier
 * 4. LLM Judge：JudgeService 分级
 * 5. TierResolver：tier → model/provider
 * 6. SessionRouterStore：持久化本次决策
 *
 * Phase 2 扩展：
 * - execute()：带 FallbackChain + RetryPolicy 的执行
 *
 * 与 ModelRouter 的关系：
 *   本类持有 ModelRouter 作为兜底路由，当开关关闭或无智能决策时回退。
 *   两者是分层嵌套关系，不是并列竞争。
 *
 * 与 AppModelConfigService 的关系：
 *   AppModelConfigService 走管理 API 通道，与 SmartRouter 无直接交互。
 */

import type { AIProvider } from '../providers/AIProvider.js';
import { ProviderRegistry } from '@modules/ai';
import { ModelRouter, type PhaseContext } from '@modules/ai';
import { JudgeService } from './JudgeService.js';
import { TierResolver } from './TierResolver.js';
import { SessionRouterStore } from './SessionRouterStore.js';
import { executeWithRetryThenFallback } from './RetryPolicy.js';
import type { RetryableResponse } from './RetryPolicy.js';
import { TaskDecomposer } from './TaskDecomposer.js';
import { OrchEngine } from './OrchEngine.js';
import type { OrchResult } from './OrchEngine.js';
import type {
  RouterConfig,
  RouterTier,
  RouteDecision,
  JudgeCloudConfig,
} from './types.js';
import { ALL_ROUTER_TIERS } from './types.js';
// 上界保护的阈值事实源（与 PlanDrivenLoop 快路径门**同源**：core `types/fastPath`）
import { DEFAULT_FAST_PATH_MAX_LENGTH } from '@shared/types/fast-path';
import {
  RouteKey,
  ROUTE_TO_TASK,
  JUDGE_ROUTES,
  CAPABILITY_ROUTES,
} from '@openliri/infra/utils/aiContract/routes';
import type { RouteKey as RouteKeyType } from '@openliri/infra/utils/aiContract/routes';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('ai:smart-router');

/**
 * 全局活跃路由层级（用于前端状态栏展示）
 */
let lastActiveTier: RouterTier = 'medium';

/**
 * 获取最后活跃的路由层级
 */
export function getLastActiveTier(): RouterTier {
  return lastActiveTier;
}

export interface SmartRouterOptions {
  /** 路由配置 */
  config: RouterConfig;
  /** Provider 注册表（用于 TierResolver） */
  providerRegistry: ProviderRegistry;
  /** 可选：本地分类函数（注入式本地模型分级） */
  classifyLocal?: (message: string) => Promise<RouterTier>;
  /** 可选：云端 Judge 用的 Provider */
  cloudJudgeProvider?: AIProvider;
  /** 可选：SessionRouterStore 实例 */
  sessionStore?: SessionRouterStore;
  /** 可选：任务分解用的 LLM Provider（不指定则只做简单分解） */
  decomposerProvider?: AIProvider;
  /** 可选：编排结果合成用的 LLM Provider（不指定则简单拼接） */
  synthesizeProvider?: AIProvider;
}

export class SmartRouter {
  private config: RouterConfig;
  private judgeService: JudgeService;
  private readonly classifyLocal:
    | ((message: string) => Promise<RouterTier>)
    | null;
  private readonly explicitCloudJudgeProvider?: AIProvider;
  private cloudJudgeProvider?: AIProvider;
  private tierResolver: TierResolver;
  private sessionStore: SessionRouterStore | null;
  private modelRouter: ModelRouter;
  private providerRegistry: ProviderRegistry;
  private taskDecomposer: TaskDecomposer;
  private orchEngine: OrchEngine;

  constructor(options: SmartRouterOptions) {
    this.config = options.config;
    this.providerRegistry = options.providerRegistry;
    this.classifyLocal = options.classifyLocal ?? null;
    this.explicitCloudJudgeProvider = options.cloudJudgeProvider;
    this.cloudJudgeProvider =
      options.cloudJudgeProvider ??
      this.resolveCloudJudgeProvider(options.config.judge);
    this.judgeService = new JudgeService(
      this.classifyLocal,
      options.config.judge,
      this.cloudJudgeProvider
    );
    this.tierResolver = new TierResolver(
      options.config,
      options.providerRegistry
    );
    this.sessionStore = options.sessionStore ?? null;
    this.modelRouter = ModelRouter.getInstance();

    // 初始化 TaskDecomposer
    const classifyFn = this.classifyLocal
      ? async (msg: string) => this.judgeService.classify(msg)
      : null;
    this.taskDecomposer = new TaskDecomposer(
      classifyFn,
      options.decomposerProvider
    );

    // 初始化 OrchEngine
    this.orchEngine = new OrchEngine(
      this.taskDecomposer,
      async (msg, opts) => {
        return this.decide(msg, opts?.sessionId, {
          skipJudge: opts?.skipJudge,
          tierHint: opts?.tierHint,
        });
      },
      async (decision, msg) => {
        // 由 execute() 使用的 executeFn 占位 — 外部应优先调用 orchestrate()
        return '';
      },
      options.synthesizeProvider
    );
  }

  /**
   * 智能路由主入口
   *
   * @param message - 用户消息
   * @param sessionId - 可选：会话 ID（用于黏性路由）
   * @param options - 可选：skipJudge 跳过 Judge，tierHint 强制指定 tier
   * @returns 路由决策
   */
  async decide(
    message: string,
    sessionId?: string,
    options?: { skipJudge?: boolean; tierHint?: RouterTier }
  ): Promise<RouteDecision> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ai.smart-router.decide', {
      'message.length': message.length,
      'session.id': sessionId ?? '',
      skip_judge: options?.skipJudge ?? false,
    });

    // 层 1：开关检测
    if (!this.config.enabled) {
      otel.endSpanSafe(span, SpanStatusCode.OK);
      return this.fallbackToModelRouter(message, '用户已关闭智能路由');
    }

    // 层 3：会话黏性（跳过分级+Judge）—— **含上界保护**（2026-10-06 加固）：
    // 当前消息明显更长（> 简单任务阈值）而黏性档位偏低（< complex）时**不复用**，
    // 交回 Judge 重新分级，避免同会话内任务复杂度突增被"欠配"。
    if (sessionId && this.config.sessionSticky !== false) {
      const sticky = await this.trySessionSticky(sessionId);
      if (sticky && !this.shouldRevalidateSticky(message, sticky.tier)) {
        lastActiveTier = sticky.tier;
        otel.endSpanSafe(span, SpanStatusCode.OK);
        return sticky;
      }
      if (sticky) {
        logger.debug('SmartRouter: 黏性档位不足以覆盖当前消息，交回 Judge', {
          sessionId,
          stickyTier: sticky.tier,
          messageLength: message.trim().length,
        });
      }
    }

    // 层 4：LLM Judge 分级
    let tier: RouterTier;
    let reason: string;

    if (options?.tierHint) {
      // Phase 3: 子任务编排传入的 tier hint，直接使用
      tier = options.tierHint;
      reason = `编排 tier hint: ${tier}`;
    } else if (options?.skipJudge) {
      tier = this.config.defaultTier;
      reason = '跳过 Judge，使用默认 tier';
    } else {
      try {
        this.ensureJudgeProvider();
        const judgeResult = await this.judgeService.classify(message);
        tier = judgeResult.tier;
        reason = judgeResult.reason;
      } catch (error) {
        await handleError(error, {
          module: 'ai:smartRouter',
          action: 'decide',
        });
        logger.warning('SmartRouter: Judge 异常，使用默认 tier', { error });
        tier = this.config.defaultTier;
        reason = 'Judge 异常，使用默认 tier';
      }
    }

    // 层 5：TierResolver 解析
    const decision = this.tierResolver.resolve(tier);
    decision.reason = `${reason} → ${decision.reason}`;

    // 记录全局活跃层级
    lastActiveTier = decision.tier;

    // 层 6：持久化会话黏性
    if (sessionId && this.sessionStore) {
      this.persistSession(sessionId, decision).catch(async (err) => {
        await handleError(err, {
          module: 'ai:smartRouter',
          action: 'persistSession',
        });
        logger.warning('SmartRouter: 会话持久化失败', { error: err });
      });
    }

    logger.debug('SmartRouter: 决策完成', {
      tier: decision.tier,
      model: decision.model,
      provider: decision.provider,
    });

    otel.endSpanSafe(span, SpanStatusCode.OK);

    return decision;
  }

  /**
   * 统一路由入口：根据 RouteKey 解析模型决策
   *
   * 替代各处散落的 modelRouter.resolve(taskType)，成为全系统唯一路由入口。
   *
   * 路由逻辑：
   * - chat 类 route（chat/coding/translation/agent/scheduled）→ 走 decide() Judge 分级
   * - 能力 route（image/embedding/vision/video/tts/stt/reranking）→ 从 modelRouter 直接取
   * - 开关关闭时 → 全部回退 modelRouter
   *
   * @param route - 路由键
   * @param options - 可选：message（chat 类需要）、sessionId、providerId
   * @returns 路由决策
   */
  resolve(
    route: RouteKeyType,
    options?: {
      message?: string;
      sessionId?: string;
      providerId?: string;
      phaseContext?: PhaseContext;
      /**
       * 跳过 LLM Judge 分级（2026-09-27，**只读场景**）：
       * 供"发送前需要知道本轮实际会用哪个模型"的调用方使用（窗口/压缩决策）。
       * 置 true 时 chat 路由不再进入 `judgeService.classify`（可能是一次 LLM 调用），
       * 直接用 会话黏性 → 默认档位 解析 ⇒ **零额外模型调用**。
       * 语义：跳过 Judge ⇒ 结果可能与"真正请求时（带 message 走 Judge）"的档位不同，
       * 故**仅用于读取/估算**，不得用于决定实际请求用哪个模型。
       */
      skipJudge?: boolean;
    }
  ): Promise<RouteDecision> {
    // 开关关闭 → 全部回退 ModelRouter 静态路由
    if (!this.config.enabled) {
      const taskType = ROUTE_TO_TASK[route];
      const model = options?.phaseContext
        ? this.modelRouter.resolveWithPhase(taskType, options.phaseContext)
        : this.modelRouter.resolve(taskType);
      const decision: RouteDecision = {
        provider: options?.providerId ?? '',
        model,
        tier: 'medium',
        reason: `SmartRouter 关闭 → ModelRouter.${taskType} → ${model}`,
        fastPath: true,
      };
      lastActiveTier = decision.tier;
      return Promise.resolve(decision);
    }

    // 能力路由：直接从 modelRouter 取（不需要 Judge 分级）
    if ((CAPABILITY_ROUTES as string[]).includes(route)) {
      const taskType = ROUTE_TO_TASK[route];
      const model = this.modelRouter.resolve(taskType);
      logger.debug(`SmartRouter: 能力路由 ${route} → ${model}`);
      const decision: RouteDecision = {
        provider: options?.providerId ?? '',
        model,
        tier: 'medium',
        reason: `能力路由: ${route} → ${model}`,
        fastPath: true,
      };
      lastActiveTier = decision.tier;
      return Promise.resolve(decision);
    }

    // Issue #588：启用状态下消费 phaseContext —— 仅当用户存在显式阶段映射
    // （ModelRouter.getPhaseMapping()[phase]）且置信度足够时优先于 Judge 档位；
    // 无显式映射时保持原有 Judge/黏性路由，避免破坏未配置阶段偏好的默认行为。
    if (options?.phaseContext) {
      const phase = options.phaseContext.phase;
      const confidence = options.phaseContext.confidence;
      const hasExplicitMapping = Boolean(
        this.modelRouter.getPhaseMapping()[phase]
      );
      if (hasExplicitMapping && (confidence == null || confidence >= 0.7)) {
        const taskType = ROUTE_TO_TASK[route];
        const model = this.modelRouter.resolveWithPhase(
          taskType,
          options.phaseContext
        );
        if (model) {
          const provider =
            this.providerRegistry.resolveModelToProviderId(model) ?? '';
          const decision: RouteDecision = {
            provider,
            model,
            tier: this.config.defaultTier,
            reason: `阶段偏好: ${phase} → ${model}`,
          };
          lastActiveTier = decision.tier;
          logger.debug('SmartRouter: 阶段偏好命中', { route, phase, model });
          return Promise.resolve(decision);
        }
      }
    }

    // chat 类路由：走 decide() 进行 Judge 分级
    const message = options?.message ?? '';
    // 2026-09-27：`skipJudge` 透传（只读场景：避免为"读模型名"而触发一次 Judge 模型调用）
    return this.decide(message, options?.sessionId, {
      ...(options?.skipJudge ? { skipJudge: true } : {}),
    });
  }

  /**
   * 查询当前路由是否启用
   */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * 获取当前路由配置
   */
  getConfig(): RouterConfig {
    return { ...this.config };
  }

  /**
   * 根据 config.judge 从 ProviderRegistry 解析云端 Judge Provider。
   * 优先级：judge.model 精确映射 → provider（id/type）→ 裸 UUID 补 db: 前缀。
   */
  private resolveCloudJudgeProvider(
    judge?: JudgeCloudConfig
  ): AIProvider | undefined {
    if (!judge) return undefined;
    const byModel = this.providerRegistry.getByModel(judge.model);
    if (byModel) return byModel;
    const byProvider = this.providerRegistry.getByType(judge.provider);
    if (byProvider) return byProvider;
    if (judge.provider && !judge.provider.startsWith('db:')) {
      return this.providerRegistry.getByType(`db:${judge.provider}`);
    }
    return undefined;
  }

  /**
   * Issue #643：启动时 Provider 可能尚未同步到 Registry；
   * 在真正执行 Judge 前再次尝试懒解析并重建 JudgeService。
   */
  private ensureJudgeProvider(): void {
    if (!this.config.judge || this.cloudJudgeProvider) return;
    const resolved = this.resolveCloudJudgeProvider(this.config.judge);
    if (!resolved) return;
    this.cloudJudgeProvider = resolved;
    this.judgeService = new JudgeService(
      this.classifyLocal,
      this.config.judge,
      resolved
    );
  }

  /**
   * 更新配置（运行时配置变化时调用）
   *
   * Issue #626：支持部分更新（前端只传 enabled/defaultTier/sessionSticky）。
   * 忽略 undefined 字段，保留未提交的 tiers/judge/fallback/重试/stats 等运行期配置；
   * tiers 做浅合并，避免仅提交部分档位时丢失其它档位。
   */
  updateConfig(config: Partial<RouterConfig>): void {
    const patch = Object.fromEntries(
      Object.entries(config).filter(([, value]) => value !== undefined)
    ) as Partial<RouterConfig>;
    const merged: RouterConfig = {
      ...this.config,
      ...patch,
      enabled: patch.enabled ?? this.config.enabled,
      defaultTier: patch.defaultTier ?? this.config.defaultTier,
      sessionSticky: patch.sessionSticky ?? this.config.sessionSticky,
      tiers: { ...(this.config.tiers ?? {}), ...(patch.tiers ?? {}) },
    };
    this.config = merged;
    this.tierResolver.updateConfig(merged);
    this.cloudJudgeProvider =
      this.explicitCloudJudgeProvider ??
      this.resolveCloudJudgeProvider(merged.judge);
    this.judgeService = new JudgeService(
      this.classifyLocal,
      merged.judge,
      this.cloudJudgeProvider
    );
  }

  /**
   * 执行路由决策（带 RetryPolicy → FallbackChain）
   *
   * 统一入口：通过 RouteKey 解析模型决策，再包裹 RetryPolicy + FallbackChain 执行。
   * 替代各处散落的"先 resolve 再手动执行"模式。
   *
   * 管线：resolve(route) → **RetryPolicy（同路径重试）** → **FallbackChain（重试耗尽才回退）** → executeFn
   *
   * 2026-11-02 根因修复：此前管线是 `FallbackChain → RetryPolicy`，且回退链的 `execute`
   * 只构造决策、从不真正调用 provider ⇒ 恒在首项"成功" ⇒ 回退链**从不生效**，
   * 同时顺序与「瞬态失败先同路径重试」相反。现改为 `executeWithRetryThenFallback`：
   * 一次瞬时 429 只会在同路径退避重试，重试耗尽后才换模型。
   *
   * @param route - 路由键（chat/image/embedding/...）
   * @param executeFn - 实际调用 provider 的函数，接收决策返回可重试响应
   * @param options - 可选：message（chat 类 Judge 需要）、sessionId
   * @returns 执行结果（含决策、响应、回退/重试信息）
   */
  async execute(
    route: RouteKeyType,
    executeFn: (decision: RouteDecision) => Promise<RetryableResponse>,
    options?: {
      message?: string;
      sessionId?: string;
    }
  ): Promise<{
    decision: RouteDecision;
    response: RetryableResponse;
    didFallback: boolean;
    retryCount: number;
  }> {
    // 通过统一路由入口获取主决策
    const primaryDecision = await this.resolve(route, {
      message: options?.message,
      sessionId: options?.sessionId,
    });

    // 先同路径重试；重试仍失败才按配置逐项回退（fastPath 不参与回退，保持既有语义）
    return executeWithRetryThenFallback(primaryDecision, {
      config: this.config,
      execute: executeFn,
      fallbacks: this.config.fallback ?? [],
      allowFallback: !primaryDecision.fastPath,
    });
  }

  /**
   * 编排复杂任务（Phase 3）
   * 当任务需要分解时自动分解并编排执行
   */
  async orchestrate(message: string): Promise<OrchResult> {
    return this.orchEngine.orchestrate(message);
  }

  /**
   * 关闭时回退到 ModelRouter 静态路由
   */
  private fallbackToModelRouter(
    message: string,
    reason: string
  ): RouteDecision {
    const taskType = this.inferTaskType(message);
    const model = this.modelRouter.resolve(taskType);

    const decision: RouteDecision = {
      provider: '',
      model,
      tier: 'medium',
      reason: `${reason} → ModelRouter.${taskType} → ${model}`,
      fastPath: true,
    };
    lastActiveTier = decision.tier;
    return decision;
  }

  /**
   * 黏性复用的**上界保护**（2026-10-06，`任务计划-20261004.md` §21.5 残余风险加固）——
   * **纯函数、零模型调用**（若为此再调一次 LLM，就失去了黏性"省一次 Judge"的意义）。
   *
   * **背景**：黏性键为 `sessionId`、TTL 30min ⇒ 同会话内任务复杂度**突增**时，盲目复用上轮
   * 档位会**欠配**（实测场景：首轮"你好" ⇒ `simple`，随后一个复杂重构请求仍走 `simple` 档）。
   *
   * **判据**（两条同时成立才拒绝复用）：
   * ① 当前消息（`trim` 后）长度 **>** `DEFAULT_FAST_PATH_MAX_LENGTH` —— 该默认值与
   *    `PlanDrivenLoop` 的**快路径门同源**（唯一事实源 `@modules/types/fastPath`，非本处自建阈值）；
   * ② 黏性档位排名 **<** `complex`（`simple` / `medium`，或未知档位 ⇒ 视为最低 ⇒ fail-closed）。
   *
   * **反向不设限**：黏性档位 ≥ `complex` 时，即便当前消息很短也**照常复用** ——
   * over-provision 只多花成本、不降质量，无需保护。
   * 档位顺序取 `ALL_ROUTER_TIERS`（同模块事实源），不硬编码序号。
   *
   * @returns `true` = 黏性不足以覆盖当前消息 ⇒ **不复用**，交回 Judge 重新分级（层 6 会覆盖旧档位）
   */
  private shouldRevalidateSticky(
    message: string,
    stickyTier: RouterTier
  ): boolean {
    if (message.trim().length <= DEFAULT_FAST_PATH_MAX_LENGTH) return false;
    const stickyRank = ALL_ROUTER_TIERS.indexOf(stickyTier);
    const complexRank = ALL_ROUTER_TIERS.indexOf('complex');
    return stickyRank < complexRank;
  }

  /**
   * 尝试从会话黏性获取上次决策
   */
  private async trySessionSticky(
    sessionId: string
  ): Promise<RouteDecision | null> {
    if (!this.sessionStore) return null;

    try {
      const record = await this.sessionStore.get(sessionId);
      if (record) {
        logger.debug('SmartRouter: 会话黏性命中', {
          sessionId,
          tier: record.tier,
        });
        return {
          provider: record.provider,
          model: record.model,
          tier: record.tier,
          reason: `会话黏性: ${record.tier}`,
        };
      }
    } catch (error) {
      await handleError(error, {
        module: 'ai:smartRouter',
        action: 'trySessionSticky',
      });
      logger.warning('SmartRouter: 会话黏性查询失败', { error });
    }

    return null;
  }

  /**
   * 持久化会话路由决策
   */
  private async persistSession(
    sessionId: string,
    decision: RouteDecision
  ): Promise<void> {
    try {
      await this.sessionStore!.set(
        sessionId,
        decision.tier,
        decision.provider,
        decision.model
      );
    } catch (error) {
      await handleError(error, {
        module: 'ai:smartRouter',
        action: 'persistSession',
      });
      logger.warning('SmartRouter: 会话持久化失败', { error });
    }
  }

  /**
   * 简单的消息 → 任务类型推断（用于 fallback 路径）
   */
  private inferTaskType(message: string): 'chat' | 'coding' | 'quick' {
    // 关键词启发式
    const lower = message.toLowerCase();

    if (
      /code|function|class|implement|refactor|debug|fix|error|bug|test/.test(
        lower
      )
    ) {
      return 'coding';
    }
    if (/hello|hi|你好|嗨|weather|time|date/.test(lower)) {
      return 'quick';
    }

    return 'chat';
  }
}
