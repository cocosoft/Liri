/**
 * AI 运维端口实现（2026-12-27，P1-2 切片 17 自 `domainSnapshotOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/ai` 等 app 模块；由 `CoreApiAppDeps.aiOps` 组合根
 * 门面惰性加载，CoreAPI.getAiOpsPort() fail-closed 消费。
 */

import type http from 'http';
import type {
  AiOpsPort,
  LlamaDownloadProgressDto,
  SystemPromptContextDto,
} from '@openliri/service/ports/aiOpsPorts';
export async function createAiOpsPort(): Promise<AiOpsPort> {
  /** `@modules/ai` barrel 取用（P1） */
  const aiModule = async () => import('@modules/ai');
  /** llama 本地模型管理模块取用（P4） */
  const llamaModule = async () =>
    import('@modules/ai/local/llama/LlamaCppServerManager.js');
  /** P5（D-214）：PromptAssembler 的**同步**能力需在构造期解析模块（方法内不可 await） */
  const ai = await aiModule();

  return {
    // ⚠️ 必须是**真对象**（原调用点将其原样透传给知识库编译端口）⇒ 不包装成替身
    getAiServiceHandle: async () => (await aiModule()).aiService,
    getDefaultAiModel: async () => {
      // 知识库编译走 DB 任务路由（knowledge_compile），不再读 aiService 的旧内存默认值
      //（该值从未从 DB/配置回填，恒为空 ⇒ 调度器误判“未配置默认模型”）。
      const { modelRouter } = await aiModule();
      const knowledgeModel =
        await modelRouter.resolveAsync('knowledge_compile');
      if (knowledgeModel) return knowledgeModel;
      return (await modelRouter.resolveAsync('default')) || '';
    },
    initGlobalEmbedding: async () => {
      await (await aiModule()).globalEmbeddingManager.initialize();
    },
    embedOneText: async (query: string) =>
      (await aiModule()).globalEmbeddingManager.embedOne(query),
    createAiService: async (opts: { defaultModel: string; apiKey: string }) =>
      (await aiModule()).createAIService({
        defaultModel: opts.defaultModel,
        apiKey: opts.apiKey,
      }),
    resolveRoleModel: async (role: 'generator' | 'verifier') =>
      (await aiModule()).modelRouter.resolveRole(role),

    // ---- 系统提示词组装（P5；2026-10-01 D-214，`services -> ai` 倒挂收口）----
    // ⚠️ 这 4 个是**同步**方法（原调用点位于同步函数内）⇒ 先在端口构造期解析模块，方法内**不再 await**。
    estimateTokensOf: (text: string) => ai.estimateTokens(text),
    getCurrentModelId: () => ai.modelManager.getCurrentModel(),
    resolveProviderIdByModel: (model: string) => {
      const resolved = ai.providerRegistry.getByModel(model);
      return resolved ? { id: resolved.id } : null;
    },
    // 端口 DTO 的 `modelGuidanceMode` 收宽为 string ⇒ 边界处收窄（同 D-154/D-202 先例）
    buildSystemPromptText: (base: string, ctx: SystemPromptContextDto) =>
      ai.buildSystemPrompt(base, ctx as never),

    // ---- 用量统计 / 计费（P2）----
    initUsageStats: async () => {
      await (await aiModule()).usageStatsService.initialize();
    },
    getLatencyStats: async () =>
      (await aiModule()).usageStatsService.getLatencyStats(),
    initModelPricing: async () => {
      await (await aiModule()).modelPricingService.initialize();
    },
    getAllModelPricing: async () =>
      (await aiModule()).modelPricingService.getAllPricing(),
    initProviders: async () => {
      await (await aiModule()).getProviderManager().initialize();
    },
    listProviders: async () =>
      (await aiModule()).getProviderManager().listProviders(),

    // ---- 模型类型推导 / 路由接管 / 翻译（P3）----
    listActiveModels: async () =>
      (await aiModule()).activeModelService.getActiveModels(),
    deriveModelTypeOf: async (capabilities: readonly string[]) =>
      (await aiModule()).deriveModelType(capabilities),
    tryHandleAiModelRoute: async (
      req: http.IncomingMessage,
      res: http.ServerResponse
    ) => {
      const { tryHandleRoute } = await import('@modules/ai');
      return tryHandleRoute(req, res);
    },
    translateText: async (request: {
      text: string;
      sourceLang: string;
      targetLang: string;
      model?: string | undefined;
    }) => {
      // sourceLang/targetLang 原为语言码联合（无端口侧静态类型可依）⇒ 边界收窄
      return (await aiModule()).translationService.translate(request as never);
    },

    // ---- llama.cpp 本地模型（P4）----
    getLlamaManager: async () => {
      const mgr = (await llamaModule()).llamaCppServerManager;
      // ⚠️ 句柄方法**保持 app 侧同步/异步形态**（getConfig/getLogContent/subscribeLogs 原为同步）
      return {
        getStatus: () => mgr.getStatus(),
        getConfig: () => mgr.getConfig(),
        updateConfig: async (patch: Record<string, unknown>) =>
          // patch 源自 JSON.parse（逐字段收窄）+ 字面量 ⇒ 边界收窄
          mgr.updateConfig(patch as never),
        restart: () => mgr.restart(),
        forceKill: () => mgr.forceKill(),
        forceKillAndRestart: () => mgr.forceKillAndRestart(),
        getLogContent: (maxLines: number) => mgr.getLogContent(maxLines),
        subscribeLogs: (onLog: (chunk: string) => void) =>
          mgr.subscribeLogs(onLog),
        migrateModels: async (opts: {
          targetDir: string;
          copy: boolean;
          overwrite: boolean;
          onProgress: (progress: unknown) => void;
          signal: AbortSignal;
        }) =>
          mgr.migrateModels({
            targetDir: opts.targetDir,
            copy: opts.copy,
            overwrite: opts.overwrite,
            onProgress: opts.onProgress,
            signal: opts.signal,
          }),
      };
    },
    ensureSafeLlamaMigrationPath: async (
      targetDir: string,
      sourceDir: string
    ) => (await llamaModule()).ensureSafeMigrationPath(targetDir, sourceDir),
    ensureLlamaProviderRegistered: async () =>
      (
        await import('@modules/ai/local/llama/registerLlamaCppProvider.js')
      ).ensureLlamaCppProviderRegistered(),
    detectLlamaHardware: async (forceRefresh: boolean) => {
      const { HardwareDetector } =
        await import('@modules/ai/local/llama/HardwareDetector.js');
      return new HardwareDetector().detect({ forceRefresh });
    },
    recommendLlamaModels: async () => {
      const { HardwareDetector } =
        await import('@modules/ai/local/llama/HardwareDetector.js');
      const { ModelRecommender } =
        await import('@modules/ai/local/llama/ModelRecommender.js');
      // 原调用点：同一 HardwareDetector 实例**既产硬件又作 recommend 实参** ⇒ 编排内聚于此
      const detector = new HardwareDetector();
      const hardware = await detector.detect();
      return new ModelRecommender().recommend(hardware, detector);
    },
    downloadLlamaModel: async (
      model: Record<string, unknown>,
      opts: {
        autoStart?: boolean | undefined;
        onProgress: (p: LlamaDownloadProgressDto) => void;
      }
    ) => {
      const { ModelDownloadService } =
        await import('@modules/ai/local/llama/ModelDownloadService.js');
      // model 源自 JSON.parse（逐字段收窄）⇒ 边界收窄；
      // 返回值以 `Record` 暴露（调用方需**展开** ⇒ app 的 interface 无隐式索引签名，故此处收窄）
      return new ModelDownloadService().downloadAndConfigure(model as never, {
        autoStart: opts.autoStart,
        onProgress: opts.onProgress,
      }) as never;
    },
  };
}
