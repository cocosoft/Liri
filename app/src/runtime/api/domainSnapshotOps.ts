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

import { globalEventBus } from '@openliri/kernel';

/** DomainSnapshotOps — 只读快照/梦境/知识库/技能·插件·通道/Ops 聚合（纯搬迁；零宿主依赖）。 */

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
        const { KnowledgeConfig } =
          await import('@openliri/knowledge/KnowledgeConfig');
        const schedulerConfig = (await KnowledgeConfig.load()).scheduler;
        const scheduler = new KnowledgeCompileScheduler(
          // aiService 为 service 层持有对象（原 handler 亦直接透传）⇒ 边界收窄
          (force?: boolean) =>
            runKnowledgeCompile(aiService as never, {
              force,
              model: opts.model,
            }),
          {
            intervalMs: schedulerConfig.intervalMs,
            // 用户配置与“AI 默认模型可用”同时满足才首启编译；opts.runOnStart 由模型解析结果决定
            runOnStart: schedulerConfig.runOnStart && opts.runOnStart,
          }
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
        const writer = new KnowledgeBaseWriter(undefined, globalEventBus);
        return writer.listSnapshots(title);
      },
      restoreKnowledgeSnapshot: async (title: string, snapshot: string) => {
        const { KnowledgeBaseWriter } =
          await import('@openliri/knowledge/KnowledgeBaseWriter.js');
        const writer = new KnowledgeBaseWriter(undefined, globalEventBus);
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

  // ---- AI 运维 P1：已迁至入口层 `entrypoints/aiOpsPortImpl.ts`（CoreApiAppDeps.aiOps）----
}
