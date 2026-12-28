/**
 * main 模型配置解析（P3-3 #1824/#1829 自 main.ts 抽出）
 */
import './bootstrap/initVariantFlags';

import {
  profileCheckpoint,
  profileReport,
  profilePhaseStart,
  profilePhaseEnd,
  getPhaseSummary,
} from '@openliri/infra/performance/StartupProfiler';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('main');

async function resolveTaskConfiguredChatModel<
  T extends { id: string; modelId: string },
>(allModels: T[]): Promise<T | null> {
  try {
    const { appModelConfigService } = await import('@modules/ai');
    await appModelConfigService.initialize();
    for (const appType of ['chat', 'default']) {
      const configured = await appModelConfigService.getModel(appType);
      if (!configured) continue;
      const hit =
        allModels.find((m) => m.id === configured) ??
        allModels.find((m) => m.modelId === configured);
      if (hit) return hit;
    }
  } catch {
    // @ignore-catch 任务分工读取失败不阻断启动 → 调用方回退首行启发式
  }
  return null;
}

/**
 * 从 DB model_registry 查询已启用聊天模型，为 SmartRouter tiers 提供默认值。
 * 仅在用户未手动配置 tiers（config.models.router.tiers 为空）时起作用。
 *
 * 分类逻辑：
 * - simple / medium: 「任务分工」配置的 chat（→ default）模型；取不到才回退"首个启用的通用聊天模型"
 *   （N-40：原直接取首个，受 `ORDER BY model_id` 影响，数字开头的 modelId 会被误选）
 * - complex / reasoning: 优先选含 reasoning capability 或名称含 reasoner/pro 的模型
 * - 排除非聊天模型（image_generation, embedding, tts 等）
 * - DB 查询失败或无可选模型时返回空（SmartRouter 走 fallback 链）
 */
export async function resolveDefaultTiersFromDb(): Promise<
  Record<string, { model: string; providerHint: string }>
> {
  const emptyTiers = {
    simple: { model: '', providerHint: '' },
    medium: { model: '', providerHint: '' },
    complex: { model: '', providerHint: '' },
    reasoning: { model: '', providerHint: '' },
  };

  try {
    const { modelPricingService } = await import('@modules/ai');
    await modelPricingService.initialize();
    const allModels = await modelPricingService.getAllPricing();
    const enabled = allModels.filter((m) => m.enabled && m.modelId);
    if (enabled.length === 0) return emptyTiers;

    // 排除非聊天能力模型
    const nonChatCaps = [
      'image_generation',
      'video_generation',
      'embedding',
      'text_to_speech',
      'speech_recognition',
      'reranking',
      'moderation',
      'image_editing',
    ];
    const chatModels = enabled
      .filter((m) => m.enabled && m.modelId)
      .filter((m) => {
        // 排除无能力声明的残留模型（capabilities=[]，无法确定用途，
        // 曾被误选为 SmartRouter 档位导致决策异常）
        if (!m.capabilities || m.capabilities.length === 0) return false;
        if (m.capabilities.some((c) => nonChatCaps.includes(c))) return false;
        return true;
      });
    if (chatModels.length === 0) return emptyTiers;

    // 推理模型：capabilities 含 thinking/extended_thinking 或名称含 reasoner/reasoning/pro
    const reasoningModels = chatModels.filter(
      (m) =>
        m.capabilities?.includes('thinking') ||
        m.capabilities?.includes('extended_thinking') ||
        m.modelId.toLowerCase().includes('reasoner') ||
        m.modelId.toLowerCase().includes('reasoning') ||
        /-pro$/i.test(m.modelId)
    );

    // N-40：优先按「任务分工」取默认档位模型（统一决策、数出同源）；
    // 取不到才回退"首个聊天模型"启发式（该启发式受 ORDER BY model_id 影响，顺序不稳定）
    const baseModel =
      (await resolveTaskConfiguredChatModel(enabled)) ?? chatModels[0];
    const defaultModel = baseModel.modelId;
    const providerHint = baseModel.providerId || '';
    const reasoningModel =
      reasoningModels.length > 0 ? reasoningModels[0].modelId : defaultModel;

    logger.info('SmartRouter tiers 已从 DB 填充', {
      simple: defaultModel,
      medium: defaultModel,
      complex: reasoningModel,
      reasoning: reasoningModel,
    });

    return {
      simple: { model: defaultModel, providerHint },
      medium: { model: defaultModel, providerHint },
      complex: { model: reasoningModel, providerHint },
      reasoning: { model: reasoningModel, providerHint },
    };
  } catch (err) {
    logger.debug('从 DB 填充 tiers 失败，使用空默认值', {
      error: (err as Error).message,
    });
    return emptyTiers;
  }
}

/**
 * 统一应用启动入口
 *
 * 根据指定的启动模式，执行环境检测、配置加载、模块系统初始化，
 * 然后分发到对应的模式处理器。
 *
 * 启动阶段分为：
 *   T0: 并行预读取（不阻塞模块初始化）
 *   T1: 模块系统初始化（仅 CRITICAL 模块，DEFERRED 模块延迟加载）
 *   T2: 模式分发 + 后台延迟加载
 */
