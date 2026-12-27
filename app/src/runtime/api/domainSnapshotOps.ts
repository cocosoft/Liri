// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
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
 * DomainSnapshotOps —— 领域只读快照 / 梦境 / 知识库文档 / 技能·插件·通道端口 / Ops 端口聚合
 *
 * 2026-10-05（文件规模债拆分，CoreAPIImpl 批 B1）：自 `CoreAPIImpl.ts` **纯搬迁**（只搬不改）。
 * 本类实现**零宿主依赖**（不访问宿主 `this` 成员）⇒ 无 deps 对象、可无参构造。
 */

import type http from 'http';
import type {
  AiOpsPort,
  LlamaDownloadProgressDto,
  SystemPromptContextDto,
} from '@openliri/service/ports/aiOpsPorts';

import type {
  AgentRoleStorePort,
  TeamStorePort,
  OrchIntelligencePort,
  WorkspaceContextPort,
  CouncilEnginePort,
  RuleEnginePort,
  LiriDetectionResultDto,
  TaskStorePort,
  ProjectItemStorePort,
  WorkflowTemplateStorePort,
  WorkflowTemplateRunOutcomeDto,
} from '@openliri/service/runtime/api/workspaceOpsPorts';


export class DomainSnapshotOps {
  // ---- 梦境（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-87）----
  // 2026-11-24（R00-003 收口）：4 个 dream 方法已移入 `CoreAPIImpl`，经组合根注入的
  // 叶子级惰性门面取值（`CoreApiAppDeps.dreamOps`）—— 保留"按叶子导入"的加载面不变。

  // ---- 知识库文档（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-88）----
  // 2026-11-24（R00-003 收口）：buildKnowledgeDocsIndex / clearKnowledgeDocsCache 已移入
  // `CoreAPIImpl` 并经组合根注入的惰性门面取值（`CoreApiAppDeps.knowledgeDocsProvider`）。

  // ---- 插件管理（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-92）----


  // ---- 工具运行时（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-93）----


  // ---- 自动回复运行时（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-202）----
  // 2026-11-24（R00-003 收口）：getAutoReplyPort 已移入 `CoreAPIImpl`，经组合根注入的
  // `autoReplyOps` 门面取值（A6-2a 起业务实现位于 `@openliri/auto-reply` 包）。

  // ---- A2A 对外面运行时（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-204）----

  /**
   * A2A 对外面端口（2026-10-01 D-204，子批 C）
   *
   * `infrastructure/http/handlers/routes/` 下 2 个文件原静态导入 app 层 `@modules/agent`
   * （`getAgentRegistry` / `buildAgentCard` / `computeAgentCardEtag` / `a2aTaskStore` /
   * `A2A_PROTOCOL_VERSION`）⇒ `infrastructure -> app` 倒挂。现按既有模式**动态**取用
   * （仅 R00-003 可见）；协议**类型**已下沉 core `types/a2a.ts` ⇒ 端口用真实类型。
   */


  // ---- 知识库运维 P1（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-95）----

  async getKnowledgeOpsPort() {
    /** FAQ 单例取用（原 handler 每处都 `getFAQService()`） */
    const faq = async () =>
      (await import('@openliri/knowledge/faq/FAQService')).getFAQService();
    /** 知识图谱：原实现每次 `new` + `init()` */
    const graph = async () => {
      const { KnowledgeGraph } =
        await import('@openliri/knowledge/graph/KnowledgeGraph');
      const g = new KnowledgeGraph();
      await g['init']();
      return g;
    };
    /** 知识库注册表单例取用（原 handler 每处 `getDefaultKnowledgeBaseRegistry()`） */
    const registry = async () =>
      (
        await import('@openliri/knowledge/KnowledgeBaseRegistry')
      ).getDefaultKnowledgeBaseRegistry();

    return {
      // ---- 数据源 ----
      syncRssDataSource: async (config: {
        intervalMs?: number | undefined;
        url?: unknown;
        maxItems?: number | undefined;
      }) => {
        const { RSSConnector } =
          await import('@openliri/knowledge/datasource/RSSConnector');
        const connector = new RSSConnector({
          type: 'rss',
          enabled: true,
          intervalMs: config.intervalMs || 3600000,
          url: config.url,
          maxItems: config.maxItems ?? 20,
        });
        return connector.sync();
      },

      // ---- 知识图谱 ----
      queryKnowledgeGraphEdges: async (params: {
        domain?: string | undefined;
        entityId?: string | undefined;
        type?: string | undefined;
        limit: number;
      }) => (await graph()).queryEdges(params),
      getKnowledgeGraphStats: async () => (await graph()).getStats(),

      // ---- 编译调度（回调与编排内聚于此）----
      startKnowledgeCompileScheduler: async (
        aiService: unknown,
        opts: { model?: string | undefined; runOnStart: boolean },
        registerNotifyFileChanged: (notify: () => void) => void
      ) => {
        const { runKnowledgeCompile } =
          await import('@openliri/knowledge/KnowledgeCompiler');
        const { KnowledgeCompileScheduler } =
          await import('@openliri/knowledge/KnowledgeCompileScheduler');
        const scheduler = new KnowledgeCompileScheduler(
          // aiService 为 service 层持有对象（原 handler 亦直接透传）⇒ 边界收窄
          (force?: boolean) =>
            runKnowledgeCompile(aiService as never, {
              force,
              model: opts.model,
            }),
          { runOnStart: opts.runOnStart }
        );
        scheduler.start();
        registerNotifyFileChanged(scheduler.notifyFileChanged.bind(scheduler));
        // 原函数声明返回 `{ stop: () => void } | null`（实现里返回 scheduler 实例）⇒ 回传等价句柄
        return { stop: () => scheduler.stop() };
      },

      // ---- FAQ ----
      listFaqEntries: async (params: {
        knowledgeBaseName: string;
        category: string | undefined;
        offset: number;
        limit: number;
      }) => (await faq()).list(params),
      countFaqEntries: async (knowledgeBaseName: string) =>
        (await faq()).count(knowledgeBaseName),
      createFaqEntry: async (params: {
        knowledgeBaseName: string;
        question: string;
        answer: string;
        similarQuestions?: string[] | undefined;
        tags?: string[] | undefined;
        category?: string | undefined;
        recommended?: boolean | undefined;
      }) => (await faq()).create(params),
      updateFaqEntry: async (id: string, params: Record<string, unknown>) =>
        // params 源自 JSON.parse（无静态类型）⇒ 边界收窄
        (await faq()).update(id, params as never),
      deleteFaqEntry: async (id: string) => {
        await (await faq()).delete(id);
      },
      deleteFaqEntries: async (ids: unknown[]) =>
        (await faq()).deleteBatch(ids as never),
      importFaqEntries: async (knowledgeBaseName: string, items: unknown[]) =>
        (await faq()).importBatch(knowledgeBaseName, items as never),
      searchFaqEntries: async (params: {
        query: string;
        knowledgeBaseName: string;
        category: string | undefined;
        topK: number;
      }) => (await faq()).search(params),
      getFaqCategories: async (knowledgeBaseName: string) =>
        (await faq()).getCategories(knowledgeBaseName),

      // ---- 语义索引（P2）----
      readSemanticIndexStamp: async (indexDir: string) => {
        const { readIndexMeta } =
          await import('@openliri/knowledge/semantic/store');
        const meta = await readIndexMeta(indexDir);
        return meta?.updatedAt ?? '';
      },
      readSemanticIndexMeta: async (indexDir: string) => {
        const { readIndexMeta } =
          await import('@openliri/knowledge/semantic/store');
        return readIndexMeta(indexDir);
      },
      createSemanticStore: async (indexDir: string) => {
        const { SemanticStore } =
          await import('@openliri/knowledge/semantic/store');
        const { globalEmbeddingManager } = await import('@modules/ai');
        await globalEmbeddingManager.initialize();
        const store = new SemanticStore(
          indexDir,
          globalEmbeddingManager.getIdentity()
        );
        await store.load();
        return store;
      },
      wipeSemanticStoreFiles: async (indexDir: string) => {
        const { wipeStoreFiles } =
          await import('@openliri/knowledge/semantic/store');
        await wipeStoreFiles(indexDir);
      },
      createSemanticIndexBuilder: async () => {
        const { IndexBuilder } =
          await import('@openliri/knowledge/semantic/builder');
        return new IndexBuilder();
      },
      getDefaultKnowledgeRoot: async () => {
        const { getDefaultKnowledgeBaseRegistry } =
          await import('@openliri/knowledge/KnowledgeBaseRegistry');
        return getDefaultKnowledgeBaseRegistry().getKnowledgeRoot();
      },

      // ---- 知识库注册表（P3：根目录复用上文 getDefaultKnowledgeRoot）----
      listKnowledgeBases: async () => (await registry()).listBases(),
      createKnowledgeBase: async (name: string, label: string, icon?: string) =>
        (await registry()).createBase(name, label, icon),
      updateKnowledgeBase: async (
        baseName: string,
        updates: { label?: string; enabled?: boolean; icon?: string }
      ) => (await registry()).updateBase(baseName, updates),
      deleteKnowledgeBase: async (baseName: string) => {
        await (await registry()).deleteBase(baseName);
      },
      cloneKnowledgeBase: async (baseName: string, target: string) =>
        (await registry()).cloneBase(baseName, target),
      duplicateKnowledgeBaseConfig: async (baseName: string, target: string) =>
        (await registry()).duplicateConfig(baseName, target),

      // ---- frontmatter（P3）----
      parseKnowledgeFrontmatter: async (content: string) => {
        const { parseFrontmatter } =
          await import('@openliri/knowledge/frontmatter');
        return parseFrontmatter(content);
      },
      parseKnowledgeTags: async (raw: string) => {
        const { parseTags } = await import('@openliri/knowledge/frontmatter');
        return parseTags(raw);
      },

      // ---- 混合搜索（P3：共享路由单例取用内聚于此）----
      searchKnowledgeRoutes: async (
        query: string,
        opts: {
          maxResults: number;
          onlyKnowledge: boolean;
          domain?: string | undefined;
        }
      ) => {
        const { getKnowledgeRouter } =
          await import('@openliri/knowledge/KnowledgeRouter');
        const router = await getKnowledgeRouter();
        return router.search(query, {
          maxResults: opts.maxResults,
          onlyKnowledge: opts.onlyKnowledge,
          domain: opts.domain,
        });
      },
      searchKnowledgeBuckets: async (
        query: string,
        opts: {
          limit: number;
          base?: string | undefined;
          domain?: string | undefined;
        }
      ) => {
        const { getKnowledgeRouter } =
          await import('@openliri/knowledge/KnowledgeRouter');
        const { createUnifiedSearchService } =
          await import('@openliri/knowledge/search/UnifiedSearchService');
        const router = await getKnowledgeRouter();
        const svc = createUnifiedSearchService(router);
        return svc.searchBucketed(query, {
          limit: opts.limit,
          base: opts.base,
          domain: opts.domain,
        });
      },

      // ---- 摘要 / 编译 / 血缘 / 体检（P3）----
      rebuildKnowledgeDigest: async () => {
        const { getDefaultDigestService } =
          await import('@openliri/knowledge/KnowledgeDigestService');
        await getDefaultDigestService().buildDigest();
      },
      runKnowledgeCompile: async (
        aiService: unknown,
        opts: { force?: boolean; model?: string; domain?: string }
      ) => {
        const { runKnowledgeCompile: runCompile } =
          await import('@openliri/knowledge/KnowledgeCompiler');
        // 原样转发三个选项（少传 domain 会静默退回全局目录，PR #14）
        await runCompile(aiService as never, opts);
      },
      getKnowledgeCompileProgress: async () => {
        const { getCompileProgress } =
          await import('@openliri/knowledge/CompileProgressTracker');
        return getCompileProgress();
      },
      queryKnowledgeLineage: async (query: {
        docPath?: string | undefined;
        artifactType?: 'page' | 'record' | 'rule' | 'node' | undefined;
        artifactId?: string | undefined;
        domain?: string | undefined;
        version?: number | undefined;
      }) => {
        const { getLineageStore } =
          await import('@openliri/knowledge/lineage/LineageStore');
        // 2026-10-25 租户级 DB §6.1：请求作用域内按当前身份取租户库单例（血缘互不可见）
        const store = getLineageStore();
        return await store.query(query);
      },
      runKnowledgeLint: async () =>
        (
          await import('@openliri/knowledge/KnowledgeLinter.js')
        ).runKnowledgeLint(),
      // C4（2026-11-10）：与编译后 lint 同源（`WikiLinter` + 编译状态基线），只读
      getKnowledgeLintRatchet: async () =>
        (
          await import('@openliri/knowledge/KnowledgeCompiler.js')
        ).readLintRatchetSnapshot(),
      getKnowledgePdfOcrInfo: async () => {
        const { isPdfOcrEnabled, SCAN_MIN_CHARS_PER_PAGE } =
          await import('@openliri/knowledge/ingestion/extractors/PdfOcrExtractor.js');
        return {
          enabled: isPdfOcrEnabled(),
          scanMinCharsPerPage: SCAN_MIN_CHARS_PER_PAGE,
        };
      },

      // ---- 快照 / 配置（P3）----
      listKnowledgeSnapshots: async (title: string) => {
        const { KnowledgeBaseWriter } =
          await import('@openliri/knowledge/KnowledgeBaseWriter.js');
        const writer = new KnowledgeBaseWriter();
        return writer.listSnapshots(title);
      },
      restoreKnowledgeSnapshot: async (title: string, snapshot: string) => {
        const { KnowledgeBaseWriter } =
          await import('@openliri/knowledge/KnowledgeBaseWriter.js');
        const writer = new KnowledgeBaseWriter();
        return writer.restoreSnapshot(title, snapshot);
      },
      getKnowledgeConfig: async () => {
        const { KnowledgeConfig } =
          await import('@openliri/knowledge/KnowledgeConfig');
        const config = await KnowledgeConfig.load();
        return config.toJSON();
      },
      updateKnowledgeConfig: async (partial: Record<string, unknown>) => {
        const { KnowledgeConfig } =
          await import('@openliri/knowledge/KnowledgeConfig');
        const config = await KnowledgeConfig.load();
        // partial 源自 JSON.parse（无静态类型）⇒ 边界收窄
        const updated = config.update(partial as never);
        await config.save();
        return updated;
      },
    };
  }

  // ---- 任务运维 P1：已迁至入口层 `entrypoints/taskOpsPortImpl.ts`（CoreApiAppDeps.taskOps）----

  // ---- AI 运维 P1（HTTP 等 service 侧消费；见 CoreAPI 声明处沿革 D-106）----

  async getAiOpsPort(): Promise<AiOpsPort> {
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
      getDefaultAiModel: async () =>
        (await aiModule()).aiService.getDefaultModel(),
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
        return (await aiModule()).translationService.translate(
          request as never
        );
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

}
