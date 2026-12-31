/**
 * SPI 装配：核心端口段（P3-3 #1824/#1829 自 spiWiring.ts 抽出）
 */
export interface SpiRegistrationContainer {
  registerDescriptor: <T>(desc: {
    id: string;
    factory: () => T;
    scope: 'singleton' | 'transient' | 'request';
  }) => void;
}

export async function registerCoreSpis(
  container: SpiRegistrationContainer
): Promise<void> {
  const { markSpiRegistered } = await import('@openliri/kernel/spi');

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
    const { notifyYieldSettled, hasYieldWaiting } =
      await import('@modules/chat/yield/YieldSettlementBridge');
    registerChatSupportPort({
      extractTodoData: (toolResult) => extractTodoData(toolResult as never),
      autoAnswerUnattended: (tool, call, session, isRecovery) =>
        autoAnswerUnattended(tool, call, session, isRecovery),
      noteDemandAsk: (session) => noteDemandAsk(session),
      stripThinkResponseTags: (content) => stripThinkResponseTags(content),
      getSettlementOutbox: () => getSettlementOutbox(),
      notifyYieldSettled: (signal) => notifyYieldSettled(signal),
      hasYieldWaiting: (sessionId) => hasYieldWaiting(sessionId),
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
}
