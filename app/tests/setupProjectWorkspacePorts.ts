/**
 * 测试期注册 `project` 的 workspace 存储端口（2026-12-01，packages 独立化 P2）
 *
 * 与生产同一映射（`app/src/entrypoints/spiWiring.ts`）：`packages/project` 已不 import
 * app/src 的 `ProjectItemStore` / `ProjectStore`，未注册时端口 fail-closed 抛错。
 * 由 `app/bunfig.toml` 的 preload 加载，覆盖全量 `bun test`。
 */

import { registerProjectWorkspacePorts } from '@modules/project/projectWorkspacePorts';
import { registerAgentRoleStoreProvider } from '@openliri/tool-agent/AgentTool/agentRolePort';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { getAgentRoleStore } from '@modules/workspace/AgentRoleStore';
import { createProjectStore } from '@modules/workspace/ProjectStore.js';
import { WorkItemStore } from '@modules/workspace/WorkItemStore.js';
import { registerCompactionRuntimeImpl } from '../src/context/compactionRuntimeImpl';
import { registerAiRuntimePort } from '@openliri/infra/utils/aiContract/runtimePort';
// `ai` 属 module-registry 托管模块 ⇒ 静态直连被门禁禁止，测试 setup 用动态导入取同一实现
const {
  default: aiService,
  providerRegistry,
  trackUsage,
  parserRegistry,
} = await import('@modules/ai');
const { resolveModelRoute } =
  await import('@modules/ai/router/resolveModelRoute.js');

registerProjectWorkspacePorts({
  createProjectItemStore: (projectId, dataDir) =>
    new ProjectItemStore(projectId, dataDir),
  createProjectStore: (dataDir) =>
    createProjectStore(dataDir, new WorkItemStore(dataDir)),
});

// 2026-12-10（P0）：tool-agent 的 AgentRoleStore 端口，与生产同一映射
registerAgentRoleStoreProvider(() => getAgentRoleStore());

// 2026-12-10（P1）：context-engine 的压缩运行时端口（AI 服务 / 摘要路由 / 预算水位 / Schema 熵）
registerCompactionRuntimeImpl();

// 2026-12-10（S3 期 2）：AI 运行时端口（模型路由 / provider 查询 / 用量记账 / AI 服务门面）
registerAiRuntimePort({
  resolveModelRoute: (route, options) => resolveModelRoute(route, options),
  providerRegistry,
  trackUsage: (raw, meta) => trackUsage(raw as never, meta as never),
  aiService,
  parseFallbackText: (text) => {
    const parsed = parserRegistry.parseFallback(text);
    return { content: parsed.content, toolCalls: parsed.toolCalls ?? null };
  },
});

// 2026-12-10（S5 期 3）：AI 模型目录端口（记录 / 能力 / 定价 / 任务映射）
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
      ModelRouter.getInstance().getTasks() as unknown as Record<string, string>,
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

// 2026-12-10（S5 期 6）：SelfWake 服务端口（app 的 CG3 单例）
{
  const { registerSelfWakeServiceProvider } =
    await import('@openliri/tasks/selfWakeServicePort');
  const { getCg3SelfWakeService } = await import('@modules/tasks/Cg3Bootstrap');
  registerSelfWakeServiceProvider(() => getCg3SelfWakeService());
}

// 2026-12-10（S5 期 7）：Chat 支撑能力端口（todo / 代答 / demand 记账 / 思考标签 / yield 结算）
{
  const { registerChatSupportPort } =
    await import('@openliri/service/ports/chatSupportPort');
  const { extractTodoData } = await import('@modules/chat/services/ChatHelper');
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

// 2026-12-10（S5 期 4）：工具接入端口（AgentTool 真身解析）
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
