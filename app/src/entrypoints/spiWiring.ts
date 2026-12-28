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
 * SPI 装配（**推送模型**）—— 2026-09-30 台账 D-128（`R00-003` ② 改造）
 *
 * **为什么放在 `entrypoints/`**：原各 SPI 文件（`core/spi/*`）在自身内部**动态导入**实现方
 * （`ai` / `services` / `channels` …）⇒ 每个文件各产生 **1 个 `core -> app|service` 动态跨层对**
 * （`R00-003` 的 ② 家族）。改为**推送模型**：**实现体在本文件构建 → 主动注册进 core 端口**。
 * 本文件位于 **entry** 层（可依赖任意层）⇒ **零新增跨层对**，且 SPI 文件不再反向导入。
 *
 * **时机**：由 `DIContainer.bootstrap()` 在**原注册点**调用（经 `BootstrapOptions.registerSpis`
 * 回调注入）⇒ **注册顺序与时机逐字不变**；实现体内部的动态导入保持**惰性**。
 *
 * **未注册时**：各端口回退 noop / 空值（消费方均有降级路径）—— 与改造前一致。
 */

/** DI 容器的最小结构（避免与本模块无谓耦合） */
export interface SpiRegistrationContainer {
  registerDescriptor: <T>(desc: {
    id: string;
    factory: () => T;
    scope: 'singleton' | 'transient' | 'request';
  }) => void;
}

/**
 * 装配全部 SPI 实现（推送模型）
 *
 * ⚠️ 顺序敏感：`AiAccess` 先于 `Knowledge`（后者经 `resolveAiAccess()` 取 `aiService`）。
 *
 * 2026-10-08（架构治理 P1 · D3 订正）：**全部 15 个可注册端口均在本文件注册** ——
 * 含 Logger / OTel / Profiler 三件套、Broadcast、PluginSystem、Knowledge。
 * 原文「其余（…）仍在 `DIContainer` 内注册」为**迁移期描述，已失实**（`DIContainer` 侧
 * 无任何 `register*Spi` 调用，全仓仅本文件装配）。本文件即 SPI 的**唯一注入点**
 * （由 `main.ts` 经 `BootstrapOptions.registerSpis` 调用）。
 */
export async function registerAllSpis(
  container: SpiRegistrationContainer
): Promise<void> {
  // 装配守卫（P1-7 / W26-16，2026-10-26）：**每个端口注册完成后立刻打标记**，
  // 供 `wiringGuard#requireSpiDependencies` 在依赖端口注册时断言顺序。
  // 机制此前只有 2 个端口在打标记（aiAccess / knowledge）⇒ 守卫对其余 15 个端口形同未启用。
  // 新增端口的约束：标记名必须出现在 `SPI_WIRING_REQUIRES` 的键里，或在
  // `app/tests/entrypoints/spiWiringCoverage.test.ts` 的「无依赖白名单」中显式声明。
  const { markSpiRegistered } = await import('@openliri/kernel/spi');

  // ---- Logger SPI（三件套；2026-09-30 D-129 转推送模型）----
  {
    const { getLogger, setGlobalConfigProvider } =
      await import('@openliri/infra/monitoring/logs/Logger');
    const { registerLoggerSpi } = await import('@openliri/kernel/spi');
    await registerLoggerSpi(container, {
      getLogger: (module) => getLogger(module),
      setGlobalConfigProvider: (provider) => setGlobalConfigProvider(provider),
    });
    markSpiRegistered('logger');
  }

  // ---- R-09（2026-12-05，事故 session_mxa7h10r0a91d1ba17）：控制面文件启动快照 ----
  // 事故中 .env / credentials.json / history.json 无可用备份 ⇒ 先建立恢复基线（保留最近 10 份）。
  {
    const { getLogger } =
      await import('@openliri/infra/monitoring/logs/Logger');
    try {
      const { snapshotControlPlaneFiles } =
        await import('@openliri/infra/environment/controlPlaneBackup');
      const snapshot = await snapshotControlPlaneFiles();
      if (snapshot.captured.length > 0 || snapshot.failures.length > 0) {
        getLogger('entrypoints:control-plane-backup').info(
          '控制面文件启动快照',
          {
            captured: snapshot.captured.map((item) => item.file),
            unchanged: snapshot.unchanged,
            missing: snapshot.missing,
            failures: snapshot.failures,
          }
        );
      }
    } catch (error) {
      getLogger('entrypoints:control-plane-backup').warn(
        '控制面文件启动快照失败（不阻断启动）',
        { error: String(error) }
      );
    }
  }

  // ---- OTel Tracing SPI（三件套）----
  {
    const { getOTelTracing } =
      await import('@openliri/infra/monitoring/otel/OTelTracing');
    const { isSpanCovered, markSpanCovered } =
      await import('@openliri/infra/monitoring/tracing/SpanCoverageRegistry');
    const { registerOTelSpi } = await import('@openliri/kernel/spi');
    await registerOTelSpi(container, {
      getTracing: () => {
        const tracing = getOTelTracing();
        return {
          getActiveSpan: () => tracing.getActiveSpan(),
          recordError: (span, error) => tracing.recordError(span, error),
          isSpanCovered: (parentSpan, name) => isSpanCovered(parentSpan, name),
          markSpanCovered: (parentSpan, name) =>
            markSpanCovered(parentSpan, name),
          startSpan: (name, attributes, parentSpan) =>
            tracing.startSpan(name, attributes, parentSpan),
          endSpan: (span, status, message) =>
            tracing.endSpan(span, status, message),
          startSpanSafe: (name, attributes, parentSpan) =>
            tracing.startSpanSafe(name, attributes, parentSpan),
          endSpanSafe: (span, status, message) =>
            tracing.endSpanSafe(span, status, message),
        };
      },
    });
    markSpiRegistered('otel');
  }

  // ---- 启动剖析 SPI（三件套）----
  {
    const { profileCheckpoint, profilePhaseStart, profilePhaseEnd } =
      await import('@openliri/infra/performance/StartupProfiler');
    const { registerStartupProfilerSpi } = await import('@openliri/kernel/spi');
    await registerStartupProfilerSpi(container, {
      profileCheckpoint: (name) => profileCheckpoint(name),
      profilePhaseStart: (phase) => profilePhaseStart(phase),
      profilePhaseEnd: (phase) => profilePhaseEnd(phase),
    });
    markSpiRegistered('startupProfiler');
  }

  // ---- SSE 广播 SPI（2026-09-30 D-121；D-129 转推送模型）----
  {
    const { broadcastEvent } =
      await import('@modules/infrastructure/http/LocalHTTPServiceSSE');
    const { registerBroadcastSpi } = await import('@openliri/kernel/spi');
    await registerBroadcastSpi(container, {
      broadcast: (event, payload) => broadcastEvent(event, payload),
    });
    markSpiRegistered('broadcast');
  }

  // ---- Agent 执行端口 SPI（2026-10-01 D-144）----
  // core/Coordinator 原直接 import `@modules/tools`（core → app 倒挂 BULK-012）；
  // 现改为经 `IAgentToolPort` 解析，实现在此注册（组合根，沿用注册表共享实例语义）。
  {
    const { resolveAgentToolInstance } = await import('@modules/tools');
    const { registerAgentToolSpi } = await import('@openliri/kernel/spi');
    const agentTool = resolveAgentToolInstance();
    if (agentTool) {
      await registerAgentToolSpi(container, agentTool);
      markSpiRegistered('agentTool');
    }
    // else：工具管理器尚未就绪 ⇒ 本时点无法注册。**不静默降级**（CS03）——
    // `resolveAgentTool()` 在未注册时**调用即抛错**，错误不会被"任务永不执行"掩盖。
  }

  // ---- 插件系统 SPI（2026-09-30 D-122；D-129 转推送模型）----
  {
    const { pluginSystem } = await import('@modules/plugins');
    const { registerPluginSystemSpi } = await import('@openliri/kernel/spi');
    await registerPluginSystemSpi(container, {
      getLoadedPlugins: () => pluginSystem.getLoader().getAllPlugins(),
    });
    markSpiRegistered('pluginSystem');
  }

  // ---- AI 能力访问 SPI（2026-09-30 D-124；D-128 转推送模型）----
  {
    const {
      aiService,
      providerRegistry,
      modelRouter,
      // 2026-10-01 D-146（`infra -> app` 收口批次 1）：memory / chronos 所需能力
      trackUsage,
      globalEmbeddingManager,
      ToolAwareClient,
      // 多租户 P1：凭据改为**访问器**（按请求身份取实例，避免冻结成本地实例）
      getCredentialStore,
      // 2026-10-01 D-155（`cost -> ai` 倒挂收口）：cost 所需模型定价投影的数据源
      ModelRegistry,
      getModelConfigById,
    } = await import('@modules/ai');
    const { BalanceStore } =
      await import('@modules/ai/providers/BalanceStore.js');
    const { getProviderManager } =
      await import('@modules/ai/providers/ProviderManager.js');
    const providerManager = getProviderManager();
    const { checkBalance } =
      await import('@modules/ai/providers/BalanceChecker.js');
    const { registerAiAccessSpi } = await import('@openliri/kernel/spi');

    await registerAiAccessSpi(container, {
      getAiService: () => aiService,
      listActiveProviders: async () => {
        await providerManager.initialize();
        const providers = await providerManager.listProviders();
        return providers
          .filter((p) => p.isActive)
          .map((p) => ({
            id: p.id,
            name: p.name,
            baseUrl: p.baseUrl,
            apiKey: p.apiKey,
          }));
      },
      refreshProviderBalance: async (
        providerId,
        baseUrl,
        apiKey,
        threshold
      ) => {
        const store = BalanceStore.getInstance();
        await store.initialize();

        const result = await checkBalance(baseUrl, apiKey);
        if (!result.success || result.data.length === 0) return null;

        const d = result.data[0];
        const remaining = d.remaining ?? null;
        const belowThreshold = remaining !== null && remaining < threshold;

        await store.setBalance(providerId, {
          remaining,
          total: d.total ?? null,
          used: d.used ?? null,
          unit: d.unit || 'CNY',
          isSupported: true,
          belowThreshold,
        });

        return {
          remaining,
          total: d.total ?? null,
          used: d.used ?? null,
          unit: d.unit || 'CNY',
        };
      },
      chatWithRole: async (role, messages, options) => {
        // 显式通过模型路由解析（DB 唯一事实来源）并匹配对应 provider，
        // 避免 model: undefined 回退默认 provider 的不可控默认模型（曾导致 Kimi-K2.6 400）
        const model = await modelRouter.resolveAsync(role as never);
        const provider =
          (model && providerRegistry.getByModel(model)) ||
          providerRegistry.getDefaultProvider();
        if (!provider) return null;

        const opts = options as Record<string, unknown>;
        const response = await provider.chat(
          messages as never,
          {
            ...opts,
            model,
          } as never
        );

        return {
          content: typeof response.content === 'string' ? response.content : '',
          model: response.model || provider.id || 'unknown',
          providerId: provider.id,
          raw: response,
        };
      },
      // ── 2026-10-01 D-146（`infra -> app` 收口批次 1）：memory / chronos 所需能力 ──
      trackUsage: (raw, meta) => {
        trackUsage(raw as never, meta as never);
      },
      getEmbeddingManager: () => globalEmbeddingManager,
      getModelRouter: () => modelRouter,
      getProviderRegistry: () => providerRegistry,
      createToolAwareClient: (provider) =>
        new ToolAwareClient(provider as never, null, null),
      // 多租户 P1：直接暴露访问器 ⇒ 每次调用按当前请求身份取凭据实例
      getCredentialStore,
      // ── 2026-10-01 D-155（`cost -> ai` 倒挂收口）：模型定价 + 规范名投影 ──
      // 三个数据源同属 `ai` 层（`ModelRegistry` 定价缓存 / 模型定义 / `ModelConfigs` 规范名），
      // 在此**边界处**合成 cost 所需的最小结构；注册表查无此模型时返回 `null`。
      getModelPricing: (modelName) => {
        const registry = ModelRegistry.getInstance();
        // 2026-10-22（用量历史归一化）：先解析 wire 别名 —— 供应商实际接收的是
        // `provider_mappings` 里的 wire 名（如 `deepseek-flash`），而规范 modelId 才是
        // 注册表/定价/用量的唯一口径。不解析 ⇒ 别名被原样写进用量库，汇总里拆成两档。
        const canonicalId = registry.resolveModelAlias(modelName);
        const pricing =
          registry.getModelPricing(canonicalId) ??
          registry.getModelPricing(modelName);
        const model =
          registry.getModel(canonicalId) ?? registry.getModel(modelName);
        const config =
          getModelConfigById(canonicalId) ?? getModelConfigById(modelName);
        if (!pricing && !model && !config) return null;
        return {
          inputPer1M: pricing?.inputPer1M ?? 0,
          outputPer1M: pricing?.outputPer1M ?? 0,
          billingMode: pricing?.billingMode ?? 'token',
          pricePerRequest: pricing?.pricePerRequest ?? 0,
          timeBasedPricing: pricing?.timeBasedPricing ?? [],
          cacheReadPer1M: model?.pricing?.cacheReadPer1M ?? 0,
          cacheWritePer1M: model?.pricing?.cacheWritePer1M ?? 0,
          canonicalName: config?.firstParty ?? canonicalId,
        };
      },
    });
    markSpiRegistered('aiAccess');
  }

  // ---- AI 运行时端口（2026-12-10，S3 期 2）----
  // `packages/*` 的模型路由 / provider 查询 / 用量记账不再 import app/src：
  // 实现经此推送注入（与 aiContract 的 `AiRuntimePort` 契约配套）。
  {
    const { registerAiRuntimePort } =
      await import('@openliri/infra/utils/aiContract/runtimePort');
    const {
      default: aiService,
      providerRegistry,
      trackUsage,
      parserRegistry,
    } = await import('@modules/ai');
    const { resolveModelRoute } =
      await import('@modules/ai/router/resolveModelRoute.js');
    registerAiRuntimePort({
      resolveModelRoute: (route, options) => resolveModelRoute(route, options),
      providerRegistry,
      trackUsage: (raw, meta) => trackUsage(raw as never, meta as never),
      aiService,
      // S5 期 4：文本兜底解析（TAOR 降级路径）经端口取用，解析器实现留 app
      parseFallbackText: (text) => {
        const parsed = parserRegistry.parseFallback(text);
        return { content: parsed.content, toolCalls: parsed.toolCalls ?? null };
      },
    });
  }

  // ---- AI 模型目录端口（2026-12-10，S5 期 3）----
  // `packages/tool-media` 的媒体工具不再 import app 的 `ai/models|providers|modelRouter`：
  // 模型记录（UUID/modelId）、能力、定价与任务映射经此推送注入（契约见
  // `aiContract/modelCatalog`）。未注册时消费方 fail-closed 抛错。
  {
    const { registerAiModelCatalogPort } =
      await import('@openliri/infra/utils/aiContract/modelCatalog');
    const { modelPricingService } =
      await import('@modules/ai/models/ModelPricingService.js');
    const { getRegistryId } =
      await import('@modules/ai/providers/ProviderSyncService.js');
    const { ModelRouter, ModelRegistry, ALL_MODEL_CONFIGS, getAIModelManager } =
      await import('@modules/ai');

    const toRecord = (r: {
      id: string;
      modelId: string;
      providerId: string;
      capabilities: string[];
    }) => ({
      id: r.id,
      modelId: r.modelId,
      providerId: r.providerId,
      capabilities: r.capabilities ?? [],
    });

    registerAiModelCatalogPort({
      listModelRecords: async () => {
        await modelPricingService.initialize();
        return (await modelPricingService.getAllPricing()).map(toRecord);
      },
      getModelRecord: async (idOrModelId) => {
        await modelPricingService.initialize();
        const record =
          (await modelPricingService.getPricingById(idOrModelId)) ??
          (await modelPricingService.getPricing(idOrModelId));
        return record ? toRecord(record) : null;
      },
      resolveProviderRegistryId: (providerId) => getRegistryId(providerId),
      getTaskModelMap: () =>
        ModelRouter.getInstance().getTasks() as unknown as Record<
          string,
          string
        >,
      resolveMappedModel: (task, providerType) =>
        ModelRouter.getInstance().resolveMapped(task as never, providerType),
      resolveTaskModel: async (task) =>
        (await ModelRouter.getInstance().resolveAsync(task as never)) || null,
      getModelCapabilities: (modelName) =>
        ModelRegistry.getInstance().getModel(modelName)?.capabilities,
      getModelPricing: (modelName) =>
        ModelRegistry.getInstance().getModelPricing(modelName),
      getModelPricingAsync: (modelName) =>
        ModelRegistry.getInstance().getModelPricingAsync(modelName),
      listModelConfigs: () =>
        Object.entries(ALL_MODEL_CONFIGS).map(([key, c]) => ({
          key,
          firstParty: c.firstParty ?? '',
          contextWindow: c.contextWindow,
          maxOutputTokens: c.maxOutputTokens,
        })),
      getModelContextWindow: (modelName) =>
        getAIModelManager().getContextWindow(modelName),
    });
  }

  // ---- 工具接入端口（2026-12-10，S5 期 4）----
  // `packages/tool-agent` 的 `agents_list` 不再 import app 的 AgentTool 解析器：
  // 绕 ToolManager 反向登记与包装器解包的实现经此推送注入（契约见
  // `infra/utils/toolContract/toolAccessPort`）。未注册时消费方 fail-closed。
  {
    const { registerToolAccessPort } =
      await import('@openliri/infra/utils/toolContract/toolAccessPort');
    const { resolveAgentToolInstance } =
      await import('@modules/tools/utils/resolveAgentToolInstance');
    const { getToolCategory } = await import('@modules/tools/toolCategories');
    registerToolAccessPort({
      resolveAgentToolInstance: () => resolveAgentToolInstance(),
      getToolCategory: (toolName) => getToolCategory(toolName),
    });
  }

  // ---- SelfWake 服务端口（2026-12-10，S5 期 6）----
  // `packages/tasks` 的 goal 空闲续接与 `tool-task` 的 SelfWakeTool 不再 import
  // app 的 `tasks/Cg3Bootstrap`：服务单例经此推送注入（未装配 ⇒ null，按既有语义降级）。
  {
    const { registerSelfWakeServiceProvider } =
      await import('@openliri/tasks/selfWakeServicePort');
    const { getCg3SelfWakeService } =
      await import('@modules/tasks/Cg3Bootstrap');
    registerSelfWakeServiceProvider(() => getCg3SelfWakeService());
  }

  // ---- Chat 支撑能力端口（2026-12-10，S5 期 7）----
  // `packages/query` 的 TAOR 适配器与 `packages/tool-agent` 的结算通知不再 import app 的 chat：
  // todo 提取 / 无人值守代答 / demand 记账 / 思考标签剥离 / yield 结算台账与投递经此推送注入。
  {
    const { registerChatSupportPort } =
      await import('@openliri/service/ports/chatSupportPort');
    const { extractTodoData } =
      await import('@modules/chat/services/ChatHelper');
    const { autoAnswerUnattended, noteDemandAsk } =
      await import('@modules/chat/interactionAutoApprove');
    const { stripThinkResponseTags } =
      await import('@modules/chat/services/context/thinkTags');
    const { getSettlementOutbox } =
      await import('@modules/chat/yield/SettlementOutbox');
    const { notifyYieldSettled } =
      await import('@modules/chat/yield/YieldSettlementBridge');
    registerChatSupportPort({
      extractTodoData: (toolResult) => extractTodoData(toolResult as never),
      autoAnswerUnattended: (tool, call, session, isRecovery) =>
        autoAnswerUnattended(tool, call, session, isRecovery),
      noteDemandAsk: (session) => noteDemandAsk(session),
      stripThinkResponseTags: (content) => stripThinkResponseTags(content),
      getSettlementOutbox: () => getSettlementOutbox(),
      notifyYieldSettled: (signal) => notifyYieldSettled(signal),
    });
  }

  // ---- 任务注册表 SPI（2026-10-01 D-147）----
  // chronos / daemon 原直接 import `@modules/tasks`（infra → app 倒挂 BULK-007，共 9 处）；
  // 现改为经 `ITaskRegistryPort` 解析，实现在此注册（子类化 BaseTask 的细节封在实现侧）。
  {
    const { taskRegistry, BaseTask } = await import('@modules/tasks');
    const { TaskType } = await import('@modules/tasks/types');
    const { registerTaskRegistrySpi } = await import('@openliri/kernel/spi');

    await registerTaskRegistrySpi(container, {
      registerLightweightTask: (kind, id, description) => {
        const type =
          kind === 'cron'
            ? TaskType.CRON
            : kind === 'dream'
              ? TaskType.DREAM
              : TaskType.DAEMON_PROCESS;
        // 轻量登记任务：仅用于 TaskRegistry 展示/追踪，无实际执行体
        class LightweightRegistryTask extends BaseTask {
          readonly type = type;
          async spawn(): Promise<void> {
            /* no-op */
          }
          async kill(): Promise<void> {
            /* no-op */
          }
        }
        return taskRegistry.register(
          new LightweightRegistryTask(id, description, '', type)
        );
      },
      updateState: (registryTaskId, state) => {
        // 值区间一致（`TaskStatus` 为字符串枚举）⇒ 边界处收窄即可
        taskRegistry.updateState(registryTaskId, state as never);
      },
    });
    markSpiRegistered('taskRegistry');
  }

  // ---- 知识图谱 SPI（2026-10-01 D-148）----
  // chronos/autoDream/DreamGraphPhase 原直接 import `@modules/knowledge/*`（infra → app 倒挂，3 处）；
  // 现改为经 `IKnowledgeGraphPort` 解析（端口只暴露"能拿到哪些对象"，业务语义留在消费方）。
  {
    const { KnowledgeGraph } =
      await import('@openliri/knowledge/graph/KnowledgeGraph');
    const { SchemaLoader } =
      await import('@openliri/knowledge/schema/SchemaLoader');
    const { DomainManager } =
      await import('@openliri/knowledge/domain/DomainManager');
    const { registerKnowledgeGraphSpi } = await import('@openliri/kernel/spi');

    await registerKnowledgeGraphSpi(container, {
      createGraph: (dbPath) => new KnowledgeGraph(dbPath),
      createSchemaLoader: (domain) => new SchemaLoader(undefined, domain),
      listDomains: async () => (await new DomainManager().list()) as never,
      generateEntityId: (domain, kind, slug) =>
        KnowledgeGraph.generateEntityId(domain, kind, slug),
    });
    markSpiRegistered('knowledgeGraph');
  }

  // ---- 会话在线质量 SPI（2026-10-06 U4，`.trae/specs/online-quality-evaluation.md` §D6）----
  // chronos/autoDream 需按"在线质量分"取进化素材，而 `turn/quality` 事件落在 **chat（app）
  // 层持有**的事件日志里 ⇒ 梦境直读即构成 `infra → app` 倒挂（同 D-148 的 KnowledgeGraph 动因）。
  // 实现装配在此：读事件（经 chat 的 `readSessionEvents`）+ 纯函数摘要（`evals/online`）。
  {
    const { registerSessionQualitySpi } = await import('@openliri/kernel/spi');
    const { summarizeTurnQuality } = await import('@modules/evals');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');

    await registerSessionQualitySpi(container, {
      getTurnQualitySummary: async (sessionId) => {
        const chat = getCoreAPI().getChatManager();
        const events = await chat.readSessionEvents(sessionId, {
          types: ['turn/quality'],
          limit: 1000,
        });
        // 无数据 ⇒ **null**（消费方跳过该路输入；不造 0 分假摘要，CS04）
        if (events.length === 0) return null;
        const s = summarizeTurnQuality(events);
        if (s.total === 0) return null;
        return {
          total: s.total,
          avgScore: s.avgScore,
          highValueTurns: s.highValueTurns,
          lowValueTurns: s.lowValueTurns,
        };
      },
    });
    markSpiRegistered('sessionQuality');
  }

  // ---- 侧车**作业挂起**端口 SPI（2026-10-13 · T1-2② C₂「提交→挂起→完成→续跑」）----
  // 消费者 = `tools/sidecar/SidecarMediaAnalyzer` 的**作业端口**（`submitJob` 首个生产调用方），
  // 由 `ImageAnalysisTool` 在 `TOOL_SIDECAR_MEDIA && TOOL_JOB_SUSPEND` 双开时选用。
  // 走 SPI 的理由：`tools/**` 与 `query/**` 同属 app 层，但既有 `query → tools`（TAORLoop 等 8 处）
  // ⇒ tools 直接 import query 会成 **tools⇄query 模块级循环**；经 core 端口（tools→core 合法）
  // 由本文件（entry，可依赖任意层）推送注册 ⇒ 零新增倒挂、零环。
  // ⚠️ 实现体受 `TOOL_JOB_SUSPEND`（**默认关**）门控 ⇒ 关时 `register/release` 为 no-op（零行为变更）。
  {
    const { registerToolJobSuspendSpi } = await import('@openliri/kernel/spi');
    const { createToolJobSuspendPort } =
      await import('@modules/query/toolJobSuspend');
    await registerToolJobSuspendSpi(container, createToolJobSuspendPort());
    markSpiRegistered('toolJobSuspend');
  }

  // ---- 协作编排统一层 · 薄端口（2026-10-07；`.trae/specs/collaboration-orchestration-port.md`）----
  // ⚠️ **预留端口**：生产中**无消费者**（消费入口未定，见 spec §5；**勿视为既有能力**）。
  // 本期只装配「**能力自述**」：三通道适配器（`agent/orchestration/` 的 SwarmChannelAdapter /
  // SchedulerChannelAdapter / RemoteChannelAdapter）的**引擎实例与 executor 是构造实参**，
  // 其提供方由**第一消费入口**决定 ⇒ 当前无提供方 ⇒ 不构造任何 adapter ⇒
  // `listChannels()` 返回 `[]`、`dispatch()` 返回 `null`（未注入依赖的通道不出现在清单）。
  // 待第一消费入口提供引擎 / executor 后，在此 `new SwarmChannelAdapter({ swarm, executor })`
  // 等并纳入通道清单。
  {
    const { registerCollaborationSpi } = await import('@openliri/kernel/spi');
    await registerCollaborationSpi(container, {
      listChannels: async () => [],
      dispatch: async () => null,
    });
    markSpiRegistered('collaboration');
  }

  // ---- 出站网关端口 SPI（2026-10-12 · 通道治理 阶段 2.1「Port Layer Only」）----
  // ⚠️ **预留端口**：生产中**暂无消费者**（后续"四原语只读出站广播"/进程外通道插件接入时消费）
  // ⇒ 登记 UW（先例 `ICollaborationPort`）。本期只把**既有** `DeliveryRouter` 能力暴露为 core 侧窄契约。
  {
    const { registerOutboundGatewaySpi } = await import('@openliri/kernel/spi');
    const { OutboundGatewayPortAdapter } =
      await import('@modules/channels/gateway/OutboundGatewayPortAdapter');
    await registerOutboundGatewaySpi(
      container,
      new OutboundGatewayPortAdapter()
    );
    markSpiRegistered('outboundGateway');
  }

  // ---- 诊断采集 SPI（2026-09-30 D-123；D-128 转推送模型）----
  {
    const { STTRegistry } =
      await import('@openliri/service/services/voice/services/sttRegistry');
    const { TTSRegistry } =
      await import('@openliri/service/services/voice/services/ttsProvider');
    const { channelRegistry } = await import('@modules/channels');
    const { mcpSystem } = await import('@openliri/mcp');
    const { registerDiagnosticsProbeSpi } =
      await import('@openliri/kernel/spi');

    await registerDiagnosticsProbeSpi(container, {
      getProvidersSnapshot: () => {
        let sttProviders: string[] = [];
        let ttsProviders: string[] = [];
        let channelNames: string[] = [];
        // 逐能力隔离：任一 provider 未初始化/抛错都不影响其余（原调用点即此语义）
        try {
          sttProviders = STTRegistry.getProviderIds();
        } catch {
          // @ignore-catch — provider 未注册属正常（延迟注册）
        }
        try {
          ttsProviders = TTSRegistry.getProviderNames();
        } catch {
          // @ignore-catch — 同上
        }
        try {
          channelNames = channelRegistry.getAll().map((ch) => ch.name);
        } catch {
          // @ignore-catch — 同上
        }
        return { sttProviders, ttsProviders, channelNames };
      },
      getMcpSnapshot: () => {
        const servers = mcpSystem.getServers();
        return {
          serverCount: Array.isArray(servers) ? servers.length : 0,
          toolCount: mcpSystem.getRegisteredMcpToolCount(),
        };
      },
    });
    markSpiRegistered('diagnosticsProbe');
  }

  // ---- 沙箱 SPI（2026-10-01 D-154；D-157 扩展 `hasWorkspacePermission`；D-200 扩展两个）----
  // security 原直接 import `@modules/sandbox`（infra → app 倒挂 BULK），
  // 现改为经 `ISandboxPort` 解析，实现在此注册（组合根，动态导入避免静态跨层依赖）。
  // D-157：permission 侧的文件权限判定（原直连 `globalWorkspaceManager`）并入**同一端口**。
  // D-200：infrastructure 侧两个 handler（`handler-utils` / `sandbox-handlers`）的取用面并入同一端口。
  {
    const {
      SandboxManager,
      globalWorkspaceManager,
      processRegistry,
      resourceLimitManager,
      resolveSandboxExecutionSignal,
    } = await import('@modules/sandbox');
    // 多租户 P3（2026-10-21）：默认工作区按**请求身份**解析。
    // 走**子路径**而非沙箱桶：本文件是启动面，桶再导出会让这段只在"已认证请求"路径
    // 用到的代码进 eager 图（`lint:startup-graph` 棘轮增长）。子入口已登记为规范入口。
    const {
      getScopedDefaultWorkspace,
      scopedActiveWorkspaceCount,
      refreshScopedDefaultWorkspacePermissions,
    } = await import('@modules/sandbox/scopedDefaultWorkspace');
    const { registerSandboxSpi } = await import('@openliri/kernel/spi');
    const sandboxManager = SandboxManager.getInstance();

    // S1（2026-10-09）：创建默认工作区。
    // 原 `globalWorkspaceManager.create()` 全仓零调用 ⇒ `get('default')` 恒 `undefined`，
    // 端口 `hasWorkspacePermission` / `isWorkspacePermissionDenied` / `activeWorkspaceCount`
    // 恒取「工作区不存在」分支（**状态面空转**）。在此（组合根，唯一注入点）建默认工作区，
    // 使权限级别（`config.sandbox.permissionLevel` → `WorkspaceManager.getDefaultPermissions()`）
    // 真正参与判定。适配器创建**无 IO**（`LocalWorkspace` / `DockerWorkspace` 均用基类
    // `initialize()`）⇒ 启动安全；`has('default')` 守卫保证幂等。
    if (!globalWorkspaceManager.has('default')) {
      await globalWorkspaceManager.create('default', {
        workingDirectory: process.cwd(),
      });
    }
    // 多租户 P3（2026-10-21）：上面只建**宿主**那一个；已认证身份各自的默认工作区
    //（`default@<tenant>:<user>`，工作目录 = 该身份 `<scoped>/workspace`）由
    // `getScopedDefaultWorkspace()` 惰性建立 —— 下方三个读取面全部改走该入口。

    // A5-①（2026-11-05）：沙箱姿态（同步纯函数）——状态接口与启动日志**共用同一次探测**。
    const { describeSandboxPosture } =
      await import('@modules/sandbox/sandboxPosture');
    const { feature } = await import('@openliri/kernel');
    const sandboxPosture = describeSandboxPosture();
    const bashInterpreterGuard = feature('BASH_INTERPRETER_GUARD');
    // S7-a（2026-11-28）：治理层的「沙箱约束校验」是否生效（`enforceSandbox`，默认 false）。
    // 状态面如实标注，不改默认值；取值在每次读取时现取（配置可热更新）。
    const { governanceConfigManager } =
      await import('@modules/governance/managers/GovernanceConfigManager');

    await registerSandboxSpi(container, {
      // 端口输入为 `Record<string, unknown>`，SandboxManager 期望具名字段
      // （`{ command?: string; dangerouslyDisableSandbox?: boolean }`）⇒ 边界处收窄断言
      shouldUseSandbox: (input) =>
        sandboxManager.shouldUseSandbox(input as never),
      isSandboxingEnabled: () => sandboxManager.isSandboxingEnabled(),
      // 同上：端口为 `Record<string, unknown>`，实现侧为 `Partial<SandboxSettings>`
      updateSettings: (settings) =>
        sandboxManager.updateSettings(settings as never),
      // 按**请求身份**取默认工作区（本地 ⇒ 宿主 'default'；已认证 ⇒ 自己的分区实例）；
      // 缺失 ⇒ false（fail-closed）
      hasWorkspacePermission: (permission) =>
        getScopedDefaultWorkspace()?.hasPermission(permission) ?? false,
      // D-200：默认工作区缺失 ⇒ false（**放行**，保持 `handler-utils` 既有行为，
      // 与上一行的 fail-closed 方向**相反**，见端口文档）
      isWorkspacePermissionDenied: (permission) => {
        const workspace = getScopedDefaultWorkspace();
        return workspace ? !workspace.hasPermission(permission) : false;
      },
      // P1-2（2026-10-27）：改级别后刷新默认工作区权限位（消除"改完要重启"）。
      // 只改权限位数组，不重建适配器；无默认工作区 ⇒ false（不建、不报错）。
      refreshDefaultWorkspacePermissions: () =>
        refreshScopedDefaultWorkspacePermissions(),
      // D-200：`GET /v1/sandbox/status` 的读取面（最小投影，子字段原样进 JSON）
      getRuntimeStatus: () => ({
        runtimeEnabled: sandboxManager.isSandboxingEnabled(),
        settings: sandboxManager.getSettings(),
        constraints: sandboxManager.getConstraints(),
        violationCount: sandboxManager.getViolations().length,
        processStats: processRegistry.getStats(),
        resourceSummary: resourceLimitManager.getSummary(),
        // 全进程 `list().size` 会把"宿主 + 其他租户共有几个工作区"暴露给单个用户 ⇒ 按身份计数
        activeWorkspaceCount: scopedActiveWorkspaceCount(),
        // P1-1（2026-10-27）：页面据此诚实降级 —— 无隔离证据时权限级别不参与判定
        runtimeIsolation: resolveSandboxExecutionSignal().mode,
        // A5-①：把「当前受不受内核级约束」如实交给设置页（风险用语言中立编码）
        posture: {
          mode: sandboxPosture.mode,
          permissionLevel: sandboxPosture.permissionLevel,
          // P2（2026-11-07）：bash 隔离状态原因（enforced / switch-off / platform-unsupported）
          bashSandboxReason: sandboxPosture.bashSandboxReason,
          landlock: sandboxPosture.landlock,
          // S7-a：fail-open 布尔位（与 openRiskCodes 的 landlock-fail-open 同源）
          failOpen: sandboxPosture.failOpen,
          // 2026-11-26（用户裁定）：非只读命令是否真的强制写隔离（决定设置页那行文案）
          shellWriteIsolated: sandboxPosture.shellWriteIsolated,
          // 2026-11-27（A 组）：写隔离的**具体后端**（landlock / sandbox-exec / windows-low-il / none）
          shellWriteIsolation: sandboxPosture.shellWriteIsolation,
          // 2026-11-27（A 组）：能力探测细节 —— 回答"为什么没隔离"（可用性 / 原因码 / probe 结论）
          capabilities: sandboxPosture.capabilities,
          openRiskCodes: sandboxPosture.openRiskCodes,
          // A5-①：解释器命令二次确认开关（默认关）—— 让用户看到"现在到底受不受这道门保护"
          bashInterpreterGuard,
        },
        // S7-a（2026-11-28）：治理沙箱校验是否真的生效（`enforceSandbox` 默认 false）。
        // `false` ⇒ 设置页「沙箱约束」仅展示，不参与执行判定 —— 必须如实告知。
        governance: {
          sandboxEnforced: governanceConfigManager.getConfig().enforceSandbox,
        },
      }),
      // P0（2026-12-07）：Windows 控制面完整性巡检 / 自愈（按需动态导入，避免启动图增长）
      inspectIntegrity: async () => {
        const { inspectWindowsIntegrityPosture } =
          await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
        return inspectWindowsIntegrityPosture();
      },
      repairIntegrity: async (options) => {
        const { cleanupStaleWindowsBashGrants, healWindowsIntegrityPosture } =
          await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
        if (options?.includeProjectRoot === true) {
          // 先按台账清理本应用遗留的临时授权/无主 Low，再做用户确认的修复
          await cleanupStaleWindowsBashGrants();
        }
        return healWindowsIntegrityPosture({
          includeProjectRoot: options?.includeProjectRoot === true,
        });
      },
    });

    // issue #7（2026-10-29）：把「本次执行是否受内核级约束」写进**启动日志**。
    // `bashEnabled` 默认 false；`failClosed` 自 2026-11-29（S7-b）起新装默认 true。
    // 此前只有文档层说明，使用者容易误读成「沙箱开了就受内核级约束」。
    // 这里只做**如实播报**，不改任何默认值与判定。
    {
      const { getLogger } =
        await import('@openliri/infra/monitoring/logs/Logger');
      const posture = sandboxPosture;
      const logger = getLogger('sandbox:posture');
      // 2026-12-26：同一进程内相同 openRisk 只告警一次，避免重复安装/路径刷屏
      const warnedOpenRisks =
        (globalThis as { __liriSandboxRiskWarned?: Set<string> })
          .__liriSandboxRiskWarned ??
        ((
          globalThis as { __liriSandboxRiskWarned?: Set<string> }
        ).__liriSandboxRiskWarned = new Set<string>());
      logger.info('沙箱姿态（本次进程）', {
        mode: posture.mode,
        permissionLevel: posture.permissionLevel,
        landlock: posture.landlock,
        // 2026-11-07（方案 §10）：bash 隔离状态（enforced / windows-enforced / switch-off …）
        bashSandboxReason: posture.bashSandboxReason,
        // 2026-11-26（用户裁定）：非只读命令是否真的强制写隔离
        shellWriteIsolated: posture.shellWriteIsolated,
        // 2026-11-27（A 组）：靠哪个后端隔离（macOS/Windows 不再看起来像"没隔离"）
        shellWriteIsolation: posture.shellWriteIsolation,
        // 2026-11-27（A 组）：能力探测细节（不可用时能直接看到原因码）
        capabilities: posture.capabilities,
      });
      for (const risk of posture.openRisks) {
        const riskKey =
          typeof risk === 'string'
            ? risk
            : (() => {
                try {
                  return JSON.stringify(risk);
                } catch {
                  // @ignore-catch — 非常规 risk 结构退化 String()
                  return String(risk);
                }
              })();
        if (warnedOpenRisks.has(riskKey)) continue;
        warnedOpenRisks.add(riskKey);
        logger.warn(
          '沙箱未受内核级约束 / fail-open（按当前配置如实播报，不阻断启动）',
          {
            risk,
          }
        );
      }
    }

    // 2026-11-07（方案 §10）：Windows bash 写隔离会**临时**把可写目录的完整性标签降为 Low，
    // 正常路径在 `finally` 恢复；进程被强杀/崩溃时来不及 ⇒ 启动时按台账补一次恢复。
    // ⚠️ 刻意**不阻塞启动**：撤销临时 WRITE_OWNER 会触发整棵目录树的 ACL 传播
    //   （真机实测 15 万文件 ≈ 8s）；失败只留日志，台账保留到下次启动。
    if (process.platform === 'win32') {
      void (async () => {
        const { getLogger: getSandboxLogger } =
          await import('@openliri/infra/monitoring/logs/Logger');
        try {
          const { cleanupStaleWindowsBashGrants, healWindowsIntegrityPosture } =
            await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
          const cleanup = await cleanupStaleWindowsBashGrants();
          if (cleanup.restored.length > 0 || cleanup.failures.length > 0) {
            getSandboxLogger('sandbox:posture').info(
              'bash 完整性标签清理（上次进程残留）',
              {
                restored: cleanup.restored,
                failures: cleanup.failures,
              }
            );
          }
          // P0（2026-12-07）：控制面被误留 Low 时先**自愈**应用自有目录，再巡检。
          // 项目根等非应用目录仍由用户自行处理；自愈失败只告警，不阻断启动。
          const heal = await healWindowsIntegrityPosture();
          if (
            heal.repaired.length > 0 ||
            heal.failures.length > 0 ||
            heal.skipped.length > 0
          ) {
            getSandboxLogger('sandbox:posture').info(
              'windows-integrity-heal（应用控制面）',
              {
                repaired: heal.repaired,
                skipped: heal.skipped,
                failures: heal.failures,
              }
            );
          }
          // R-04（2026-12-05）：控制面/项目根为 Low ⇒ 显式告警；授权侧 preflight 会拒绝低完整性目标
          // （fail-closed），直到自愈成功或用户修复标签。
          const posture = heal.posture;
          if (!posture.ok) {
            getSandboxLogger('sandbox:posture').warn(
              'windows-integrity-low：控制面/项目根完整性自检未通过（Low 或标签不可读），已按 fail-closed 拒绝沙箱写授权',
              {
                low: posture.low,
                unreadable: posture.unreadable,
                repair:
                  '应用已尝试自愈控制面；项目根等非应用目录请在 Medium/High 终端执行 icacls "<path>" /setintegritylevel (OI)(CI)Medium',
              }
            );
          }
        } catch (error) {
          // @ignore-catch 清理属兜底：失败不得阻断启动（台账保留，下轮重试）
          getSandboxLogger('sandbox:posture').warn(
            'bash 完整性标签清理失败（不阻断启动）',
            { error: String(error) }
          );
        }
      })().catch(() => {
        // 日志通道本身不可用 ⇒ 静默（清理属兜底，绝不阻断启动）
      });
    }

    // G4 M0-③（2026-11-12）：沙箱姿态与违规摘要**定期原子落盘**，供只读围栏进程消费。
    // 为什么落文件而不是新增端口：围栏必须在主进程卡死/被降级时仍能取证，不能经主进程 API 自证。
    // 失败不阻断启动（围栏侧按 missing / stale 处理）；读写契约见
    // `dev_docs/20261112/G4-围栏工程形态设计-20261112.md` §3。
    {
      const { startSandboxPostureSnapshotWriter } =
        await import('./sandboxPostureSnapshot');
      startSandboxPostureSnapshotWriter({
        // 每次现取：姿态随配置变化，不复用启动时的 `sandboxPosture` 快照
        read: async () => {
          const base = {
            posture: describeSandboxPosture(),
            // M0-①（2026-11-12）：违规记录不再是空面 —— 各平台拒绝点经
            // `recordSandboxViolation()` 写入；数量与最近条目均由快照派生
            violations: sandboxManager.getViolations(),
          };
          if (process.platform !== 'win32') return base;
          // R-11（2026-12-05）：把「控制面/项目根标签是否 Low」纳入围栏可见读数。
          try {
            const { inspectWindowsIntegrityPosture } =
              await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
            return {
              ...base,
              windowsIntegrity: await inspectWindowsIntegrityPosture(),
            };
          } catch {
            // @ignore-catch 巡检失败不写该字段（快照仍可落盘，围栏按缺省处理）
            return base;
          }
        },
      });
    }

    markSpiRegistered('sandbox');
  }

  // ---- Hook 链 SPI（2026-10-01 D-155）----
  // cost 原直接 import `@modules/hooks`（infra -> app 倒挂），
  // 现改为经 `IHookChainPort` 解析，实现在此注册（组合根，动态导入避免静态跨层依赖）。
  {
    const { HookChainManager } = await import('@modules/hooks');
    const { registerHookChainSpi } = await import('@openliri/kernel/spi');
    const hookChainManager = HookChainManager.getInstance();
    await registerHookChainSpi(container, {
      // 端口载荷 `{ event, data, sessionId }` 与 `HookContext` 值相容，边界处收窄
      // （`HookContext` 带索引签名，端口不引 app 类型）。
      // 2026-10-01 D-168：返回值投影为 `{ blocked }`（`memory` 需要 before 阻断语义，
      // 投影 `result.before` 的"失败或阻止继续"，不把 app 侧 `HookResult` 泄进 core）。
      execute: async (hookName, payload) => {
        const result = await hookChainManager.execute(
          hookName,
          payload as never
        );
        return {
          blocked: result.before.some(
            (hookResult) =>
              !hookResult.success || hookResult.preventContinuation === true
          ),
        };
      },
    });
    markSpiRegistered('hookChain');
  }

  // ---- 知识库运维 SPI（2026-09-30 D-125；D-129 转推送模型）----
  // ⚠️ 依赖 `AiAccess` 已注册（编译经 `resolveAiAccess()` 取 `aiService`）
  {
    const { runKnowledgeCompile } =
      await import('@openliri/knowledge/KnowledgeCompiler');
    const { runKnowledgeLint } =
      await import('@openliri/knowledge/KnowledgeLinter');
    const { getDefaultDigestService } =
      await import('@openliri/knowledge/KnowledgeDigestService');
    const { registerKnowledgeSpi, resolveAiAccess } =
      await import('@openliri/kernel/spi');

    await registerKnowledgeSpi(container, {
      runCompile: async (options) => {
        // `aiService` 经 AiAccessService SPI 取得（core → core）；未注册时无 AI 能力 ⇒ 跳过编译
        const aiService = resolveAiAccess().getAiService();
        if (!aiService) return { compiled: 0, skipped: 0, errors: [] };

        const r = await runKnowledgeCompile(aiService as never, {
          force: options?.force ?? false,
          model: options?.model,
          // PR #14：域内编译（缺省 ⇒ 全局 knowledge）；此处不转发会静默退回全局
          domain: options?.domain,
        });
        return { compiled: r.compiled, skipped: r.skipped, errors: r.errors };
      },
      runLint: async () => {
        const r = await runKnowledgeLint();
        return { issues: r.issues.map((i) => ({ message: i.message })) };
      },
      buildDigest: async () => {
        const digestService = getDefaultDigestService();
        await digestService.buildDigest();
      },
    });
    // knowledge 的实现体（`KnowledgeService`）自身也会打标记 ⇒ 此处重复调用是幂等的（Set），
    // 保留是为了让「装配声明」在本文件内**可见且可被覆盖测试枚举**。
    markSpiRegistered('knowledge');
  }

  // ---- runtime 组合根端口（P37，2026-11-06）----
  // `packages/service/src/runtime` 不再直连 app：审批续跑 / Inbox 卡片回填 / PDCA 恢复
  // 经这两个注入缝取实现（同 D-128 推送模型）。未注册时消费方按「不可用」降级。
  {
    const { registerRuntimeSessionGatewayFactory } =
      await import('@openliri/service/runtime/sessionGatewayProvider');
    const { createSessionGateway } =
      await import('@modules/session/SessionGateway');
    registerRuntimeSessionGatewayFactory(() => createSessionGateway());

    const { registerRuntimeCoreApiProvider } =
      await import('@openliri/service/runtime/api/coreApiProvider');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    registerRuntimeCoreApiProvider(() => getCoreAPI());

    const { registerRuntimeTitleGeneratorFactory } =
      await import('@openliri/service/runtime/api/runtimeAgentPort');
    const { getTitleGenerator } = await import('@modules/agent');
    registerRuntimeTitleGeneratorFactory(() => getTitleGenerator());
  }

  // ---- channels 组合根端口（拆包前置 P0，2026-11-13）----
  // `channels` 迁入 `packages/channels` 后不再直连 app 单例：入站路由所需的
  // `chatStream` / `resolveInteraction` 经注入缝取实现（同 P37 推送模型）。
  {
    const { registerChannelCoreApiProvider } =
      await import('@modules/channels/runtimePorts');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    registerChannelCoreApiProvider(() => getCoreAPI());
  }

  // ---- channels → service 值入口（2026-12-01，packages 独立化 P2）----
  // channels 不再 import service 的值：执行归属 / Inbox 审批 / 文件注册经此注入，
  // 从而消除 `channels ↔ service` 的包级双向依赖（channels 仍可用同一实现，行为不变）。
  {
    const { registerChannelServicePorts } =
      await import('@modules/channels/servicePorts');
    const execution = await import('@openliri/service/execution');
    const inbox = await import('@openliri/service/runtime/InboxManager');
    const approval = await import('@openliri/service/runtime/inboxApproval');
    const fileRegistry =
      await import('@openliri/service/services/file/FileRegistry');
    registerChannelServicePorts({
      execution: {
        getManager: execution.getExecutionManager,
        getSessionOwner: execution.getSessionOwner,
        emitDecision: execution.emitOwnershipDecision,
      },
      inbox: {
        resolveApproval: approval.resolveInboxApproval,
        manager: () => inbox.inboxManager,
      },
      files: {
        registry: () => fileRegistry.FileRegistry.getInstance(),
      },
    });
  }

  // ---- session 工具作用域端口（P1，2026-11-13）----
  // `session` 并入 `packages/service` 后不再动态 import app 的 `tool/ToolScopeManager`
  // （否则断链 + service→app 倒挂）；剪枝时的会话级 scope 回收经此注入。
  {
    const { registerToolScopeDisposer } =
      await import('@modules/session/toolScopePort');
    const { toolScopeManager } =
      await import('@modules/tool/ToolScopeManager.js');
    registerToolScopeDisposer(toolScopeManager);
  }

  // ---- session 定时修剪项目台账清理端口（Issue #1759）----
  {
    const { registerPrunedSessionCleanup } =
      await import('@modules/session/prunedSessionCleanupPort');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    registerPrunedSessionCleanup({
      cleanupDeletedSession: async (sessionId, metadata) => {
        const raw = metadata?.projectId ?? metadata?.workspaceId;
        const projectId = typeof raw === 'string' ? raw.trim() : '';
        if (projectId) {
          const workspacePort = await getCoreAPI().getWorkspaceOpsPort();
          const store = await workspacePort.getProjectStore();
          if (store.get(projectId)) {
            store.detachSession(projectId, sessionId);
          }
        }
        // 2026-12-28 Issue #1789：定时修剪删除会话后广播，客户端实时刷新列表/标签
        try {
          const { broadcastEvent } =
            await import('@modules/infrastructure/http/handlers/handler-utils');
          broadcastEvent('session:deleted', { id: sessionId });
        } catch {
          // @ignore-catch — 广播失败不影响项目台账清理与修剪主流程
        }
      },
    });
  }

  // ---- project workspace 存储端口（2026-12-01，packages 独立化 P2）----
  // `packages/project` 的隐式引擎 / 需求追踪 / 迁移需要 app/src/workspace 的存储实现；
  // 经端口推送注入（测试期由 `app/tests/setupProjectWorkspacePorts.ts` 做同一映射）。
  {
    const { registerProjectWorkspacePorts } =
      await import('@modules/project/projectWorkspacePorts');
    const { ProjectItemStore } =
      await import('@modules/workspace/ProjectItemStore');
    const { createProjectStore } =
      await import('@modules/workspace/ProjectStore.js');
    const { WorkItemStore } =
      await import('@modules/workspace/WorkItemStore.js');
    registerProjectWorkspacePorts({
      createProjectItemStore: (projectId, dataDir) =>
        new ProjectItemStore(projectId, dataDir),
      createProjectStore: (dataDir) =>
        createProjectStore(dataDir, new WorkItemStore(dataDir)),
    });
  }

  // ---- tool-agent 角色存储端口（2026-12-10，工具层 P0 止血）----
  // `AgentTool` 过去动态 import app 的 `AgentRoleStore`；改为组合根推送注入，
  // 包内不再反向依赖 app/src。
  {
    const { registerAgentRoleStorePort } = await import('./agentRoleStorePort');
    await registerAgentRoleStorePort();
  }

  // ---- 压缩编排运行时端口（2026-12-10，P1 context 核心下沉）----
  // `packages/context-engine` 的 CompactionOrchestrator 不再 import app/src 的
  // `ai` / `tools` / `query`；AI 服务、摘要模型路由、日预算水位、Schema 熵在此推送注入。
  // 实现与测试 setup 共用（`app/src/context/compactionRuntimeImpl.ts`）。
  {
    const { registerCompactionRuntimeImpl } =
      await import('../context/compactionRuntimeImpl');
    registerCompactionRuntimeImpl();
  }

  // ---- evals 默认对话端口（2026-12-01，packages 独立化 P2）----
  // `packages/evals` 的默认对话实现需要 `@modules/ai` ⇒ 已上移到 app 组合根
  // （`app/src/evals/adversarialChatImpl.ts`），此处推送注入；评测 CLI 独立进程由
  // `app/scripts/run-evals.ts` 做同一注册。行为与迁移前一致（含空内容可见化日志）。
  {
    const { registerDefaultAdversarialChat } =
      await import('@modules/evals/adversarialProposer');
    const { createAiServiceChatImpl } =
      await import('../evals/adversarialChatImpl');
    registerDefaultAdversarialChat(() => createAiServiceChatImpl());
  }
}
