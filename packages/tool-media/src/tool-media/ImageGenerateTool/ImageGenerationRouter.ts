/**
 * ImageGenerationRouter
 * 图像生成协调器：缓存、安全检查、prompt 增强、费用追踪
 *
 * Provider 级别回退（fallback 链）已由 SmartRouter.execute() 接管。
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error/handleError';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { RouteKey } from '@openliri/infra/utils/aiContract';
import { getAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
import { getAiModelCatalogPort } from '@openliri/infra/utils/aiContract/modelCatalog';
import type {
  ImageGenerationParams,
  ImageGenerationResult,
} from '@openliri/infra/utils/aiContract';
import type {
  ImageGenerationProvider,
  ImageGenerationConfig,
  CostRecord,
  ProviderConfig,
} from './types';
import { getDefaultGenerationConfig } from './types';
import { SDWebUIProvider } from './providers/SDWebUIProvider';
import { ImageGenerationCache } from './ImageGenerationCache';
import { getImageSafetyFilter } from './ImageSafetyFilter';

const logger = getLogger('tools:imageGenerate');

export class ImageGenerationRouter {
  private providers: ImageGenerationProvider[] = [];
  private config: ImageGenerationConfig;
  private cache: ImageGenerationCache;
  private providerMap = new Map<string, ImageGenerationProvider>();

  constructor(config?: Partial<ImageGenerationConfig>) {
    this.config = { ...getDefaultGenerationConfig(), ...config };
    this.cache = new ImageGenerationCache(this.config.cache);
  }

  /** 更新配置（仅更新缓存和通用配置，Provider 由 setProviders 管理） */
  updateConfig(config: Partial<ImageGenerationConfig>): void {
    this.config = { ...this.config, ...config };
    this.cache.updateConfig(this.config.cache);
  }

  /**
   * 直接注入 Provider 实例（跳过 config 类型映射）
   * 由 ImageGenerationTool.getRouter() 调用，Provider 来自模型管理基础设施
   */
  setProviders(providers: ImageGenerationProvider[]): void {
    this.providers = providers;
    this.providerMap.clear();
    for (const p of providers) {
      this.providerMap.set(p.type, p);
    }
    logger.info('ImageGenerationRouter · 直接注入 Provider', {
      providerCount: this.providers.length,
      providers: this.providers.map((p) => p.name),
    });
  }

  /** 获取所有已注册的 Provider */
  getProviders(): ImageGenerationProvider[] {
    return [...this.providers];
  }

  /** 根据类型获取 Provider */
  getProvider(type: string): ImageGenerationProvider | undefined {
    return this.providerMap.get(type);
  }

  /** 获取当前配置 */
  getConfig(): ImageGenerationConfig {
    return { ...this.config };
  }

  /**
   * 图片生成（单 Provider 调用，fallback 由 SmartRouter 接管）
   *
   * 管线：缓存检查 → 安全检查 → prompt 增强 → 单 Provider 调用
   * Provider 级别回退由上层 SmartRouter.execute() 的 FallbackChain 处理。
   */
  /**
   * @param options.skipCache 跳过读/写缓存（自动补足 `n` 时必须开启）：
   *   补足过程会多次请求同一 prompt，复用缓存会返回**同一批图** ⇒ 补足变成重复图。
   */
  async generate(
    params: ImageGenerationParams,
    options?: { skipCache?: boolean }
  ): Promise<{
    result: ImageGenerationResult;
    costBreakdown: CostRecord[];
    totalCostUsd: number;
    usedProvider: string;
  }> {
    const costBreakdown: CostRecord[] = [];
    let totalCostUsd = 0;
    /** 收集每个 Provider 的具体失败原因 */
    const providerErrors: Array<{ provider: string; error: string }> = [];

    logger.info('ImageGenerationRouter.generate() 入口', {
      prompt: params.prompt.slice(0, 80),
      size: params.size,
      providersCount: this.providers.length,
      providers: this.providers.map((p) => p.name),
    });

    // #2402：安全过滤必须在缓存读取之前执行，策略收紧后旧缓存不得绕过
    const safetyFilter = getImageSafetyFilter();
    const safetyCheck = safetyFilter.beforeGenerate(params.prompt);
    if (!safetyCheck.passed) {
      logger.warn('ImageGenerationRouter · 安全过滤拦截', {
        reason: safetyCheck.reason,
        keywords: safetyCheck.blockedKeywords,
      });
      return {
        result: {
          success: false,
          data: [],
          error: safetyCheck.reason || 'Content safety check failed',
          durationMs: 0,
        },
        costBreakdown: [],
        totalCostUsd: 0,
        usedProvider: 'none',
      };
    }

    // 检查缓存（自动补足时必须绕过，否则会命中同一批图）
    if (this.config.cache.enabled && !options?.skipCache) {
      const cached = this.cache.get(params);
      if (cached) {
        logger.info('ImageGenerationRouter · 缓存命中', {
          prompt: params.prompt.slice(0, 50),
        });
        return {
          result: cached,
          costBreakdown: [
            {
              provider: 'cache',
              status: 'success',
              estimatedCostUsd: 0,
              latencyMs: 0,
            },
          ],
          totalCostUsd: 0,
          usedProvider: 'cache',
        };
      }
    }

    // 通过统一模型路由解析模型名，匹配对应 Provider
    // 注：Provider 级别的 fallback 链已由 SmartRouter.execute() 的 FallbackChain 接管
    const providers = this.providers;
    if (providers.length === 0) {
      return {
        result: {
          success: false,
          data: [],
          error: 'No image generation provider configured',
          durationMs: 0,
        },
        costBreakdown: [],
        totalCostUsd: 0,
        usedProvider: 'none',
      };
    }

    // 解析模型名（优先用 params.model，否则从模型管理任务分工获取）
    const resolvedModel =
      params.model ||
      (await getAiRuntimePort().resolveModelRoute(RouteKey.IMAGE_GENERATE));

    // 通过 resolvedModel 匹配对应 Provider，优先尝试匹配到的 Provider
    let matchedProvider: ImageGenerationProvider | null = null;
    if (resolvedModel && providers.length > 0) {
      try {
        const modelRecord =
          await getAiModelCatalogPort().getModelRecord(resolvedModel);

        if (modelRecord?.providerId) {
          matchedProvider =
            providers.find(
              (p) => (p as any).providerId === modelRecord.providerId
            ) || null;

          if (matchedProvider) {
            logger.info(
              'ImageGenerationRouter · 通过模型匹配到 Provider，优先尝试',
              {
                model: resolvedModel,
                providerId: modelRecord.providerId,
                provider: matchedProvider.name,
              }
            );
          }
        }
      } catch (err) {
        logger.warning('ImageGenerationRouter · 模型 Provider 匹配失败', {
          error: (err as Error).message,
        });
      }
    }

    // 构建候选列表：匹配到的 Provider 优先，其余保持原顺序作为 fallback
    const candidates = matchedProvider
      ? [matchedProvider, ...providers.filter((p) => p !== matchedProvider)]
      : providers;

    // 对每个 Provider 尝试（fallback 链）
    let provider = candidates[0];
    for (const candidate of candidates) {
      provider = candidate;
      let actualModelName: string | undefined;

      if (resolvedModel) {
        try {
          const modelRecord =
            await getAiModelCatalogPort().getModelRecord(resolvedModel);

          if (modelRecord) {
            actualModelName = modelRecord.modelId;
          }
        } catch (err) {
          logger.warning('ImageGenerationRouter · 模型 Provider 匹配失败', {
            error: (err as Error).message,
          });
        }
      }

      // 注入模型名
      const currentParams =
        actualModelName && actualModelName !== params.model
          ? { ...params, model: actualModelName }
          : params;

      const otel = getOTelTracing();
      const providerStart = Date.now();
      const providerSpan = otel.startSpanSafe('image.generate.provider', {
        'provider.name': candidate.name,
        'provider.type': candidate.type,
        'prompt.length': currentParams.prompt.length,
        'image.size': currentParams.size ?? '1024x1024',
      });

      try {
        const result = await candidate.generate({
          ...currentParams,
          prompt: this.enhancePrompt(currentParams.prompt),
        });
        const latencyMs = Date.now() - providerStart;

        if (result.success) {
          otel.endSpanSafe(providerSpan, SpanStatusCode.OK);
          // Issue #1381：费用估算失败不得让已成功生成被外层 catch 误判为 Provider 失败
          let estimatedCostUsd = 0;
          try {
            const cost = await candidate.estimateCost(currentParams);
            if (Number.isFinite(cost.estimatedUsd) && cost.estimatedUsd > 0) {
              estimatedCostUsd = cost.estimatedUsd;
            }
          } catch (costError) {
            logger.warning('ImageGenerationRouter · 费用估算失败，按 0 记录', {
              provider: candidate.name,
              error:
                costError instanceof Error
                  ? costError.message
                  : String(costError),
            });
          }
          totalCostUsd += estimatedCostUsd;
          costBreakdown.push({
            provider: candidate.name,
            status: 'success',
            estimatedCostUsd,
            latencyMs,
          });

          if (this.config.cache.enabled && !options?.skipCache) {
            // Issue #1383：写入使用与入口 cache.get(params) 相同的请求身份，
            // 不能用注入了 actualModelName 的 currentParams，否则缓存永不命中
            this.cache.set(params, result);
          }

          // 2026-11-28（真机日志）：首轮 Provider 成功**不是回退** —— 旧实现无论
          // `attemptIndex` 都打「Fallback 成功」，正常生图日志里每次都出现"回退成功"，
          // 读日志时容易误判成生图链路在退化。
          const attemptIndex = providers.indexOf(candidate);
          logger.info(
            attemptIndex > 0
              ? 'ImageGenerationRouter · Fallback 成功'
              : 'ImageGenerationRouter · 生成成功',
            { provider: candidate.name, attemptIndex }
          );
          return {
            result,
            costBreakdown,
            totalCostUsd,
            usedProvider: candidate.name,
          };
        }

        // 当前 Provider 失败，记录并尝试下一个
        otel.endSpanSafe(providerSpan, SpanStatusCode.ERROR, result.error);
        costBreakdown.push({
          provider: candidate.name,
          status: 'failed',
          estimatedCostUsd: 0,
          latencyMs,
        });
        providerErrors.push({
          provider: candidate.name,
          error: result.error || '未知错误',
        });

        logger.warn('ImageGenerationRouter · Provider 失败，尝试下一个', {
          provider: candidate.name,
          error: result.error,
          remainingProviders: providers
            .slice(providers.indexOf(candidate) + 1)
            .map((p) => p.name),
        });
      } catch (error) {
        const latencyMs = Date.now() - providerStart;
        otel.endSpanSafe(providerSpan, SpanStatusCode.ERROR, String(error));

        costBreakdown.push({
          provider: candidate.name,
          status: 'failed',
          estimatedCostUsd: 0,
          latencyMs,
        });
        providerErrors.push({
          provider: candidate.name,
          error: (error as Error).message,
        });

        logger.warn('ImageGenerationRouter · Provider 异常，尝试下一个', {
          provider: candidate.name,
          error: (error as Error).message,
          remainingProviders: providers
            .slice(providers.indexOf(candidate) + 1)
            .map((p) => p.name),
        });
      }
    }

    // 所有 Provider 都失败，返回最终失败结果含各 Provider 具体原因
    const attemptedNames = costBreakdown.map((c) => c.provider).join(', ');
    const firstError = providerErrors[0]?.error || '未知错误';

    // 检测是否为内容安全拦截（服务商内容审核过滤）
    const allErrors = providerErrors
      .map((e) => e.error.toLowerCase())
      .join(' ');
    const safetyKeywords = [
      'safety',
      'content filter',
      'content_filter',
      'moderation',
      'blocked',
      'flagged',
      'nsfw',
      'inappropriate',
      'policy',
      'guidelines',
      'terms of service',
      'prohibited',
      'refused',
      'rejected',
      'not allowed',
    ];
    const isSafetyBlock = safetyKeywords.some((kw) => allErrors.includes(kw));

    logger.warn('ImageGenerationRouter · 所有 Provider 均已失败', {
      attemptedProviders: costBreakdown.map((c) => c.provider),
      errors: providerErrors,
      isSafetyBlock,
    });

    let errorDetail: string;
    if (isSafetyBlock) {
      errorDetail =
        `图像生成被服务商内容安全策略拦截。` +
        `\n原因：${firstError}` +
        `\n这意味着提示词中含有服务商（${attemptedNames}）判定为敏感或违规的内容，API 直接拒绝生成，不扣费。` +
        `\n你应该明确告知用户：生成被安全策略拦截了，不要静默结束。` +
        `\n建议：1) 用更含蓄、艺术化的描述重试 2) 换用英文 prompt（有时英文更容易通过审查） 3) 换一个更宽松的模型。` +
        `\n(providerErrors=${providerErrors.length}, providers=${this.providers.length})`;
    } else {
      errorDetail = `[v2] 图像生成失败 — ${firstError} (providerErrors=${providerErrors.length}, providers=${this.providers.length})`;
    }

    return {
      result: {
        success: false,
        data: [],
        error: errorDetail,
        durationMs: 0,
      },
      costBreakdown,
      totalCostUsd,
      usedProvider: 'none',
    };
  }

  /**
   * Prompt 增强
   * 根据配置的模式对原始 prompt 进行增强处理
   */
  private enhancePrompt(raw: string): string {
    const config = this.config.promptEnhancement;

    if (!config.enabled || config.mode === 'none') {
      return raw;
    }

    // template 模式：附加风格预设
    if (config.mode === 'template' && config.stylePresets) {
      const styleKeys = Object.keys(config.stylePresets);
      if (styleKeys.length === 0) return raw;

      // 简单的关键词匹配选择风格
      for (const key of styleKeys) {
        if (raw.toLowerCase().includes(key.toLowerCase())) {
          return `${raw}, ${config.stylePresets[key]}`;
        }
      }
    }

    return raw;
  }

  /** 清空缓存 */
  clearCache(): void {
    this.cache.clear();
  }
}
