/**
 * LLM 对话 AI 依赖实现（2026-12-27，P1-2 切片 17 自 `runtime/api/llmChatOps.ts` 抽出）
 *
 * 入口层允许动态导入 `@modules/ai`；由 `CoreApiAppDeps.llmChatAi` 组合根门面惰性加载，
 * `LlmChatOpsDeps.getAiOps()` 按原有懒加载时机（仅初始化/路由需要时）取用。
 */

import { PermissionManager } from '@openliri/infra/permission';
import type { ChatManager } from '@modules/chat';
import type { ToolManager } from '@modules/tools';
import type { PhaseContext, RouteKey } from '@modules/ai';

/**
 * 装配 LLM 客户端（原 `ensureLLMClientInitialized` 内的 `@modules/ai` 初始化段）：
 * DB Provider 同步 → 模型/环境 Provider 兜底 → ToolAwareClient → 权限管理器 → ChatManager 初始化。
 * 失败直接抛错，由 `LlmChatOps` 外层 try/catch 统一记录 warning（行为与迁移前一致）。
 */
export async function bootstrapLlmClient(
  chatManager: ChatManager,
  toolManager: ToolManager
): Promise<void> {
  const {
    syncDBProvidersToRegistry,
    detectUnifiedProviders,
    resolveModelRoute,
    RouteKey: routeKeys,
    providerRegistry,
    ToolAwareClient,
  } = await import('@modules/ai');

  // 从 DB 同步所有活跃 Provider 到运行时 ProviderRegistry
  await syncDBProvidersToRegistry();

  // 从 ModelRouter 获取当前全局模型，按模型匹配 Provider
  const currentModel = await resolveModelRoute(routeKeys.CHAT);
  let provider = currentModel
    ? providerRegistry.getByModel(currentModel)
    : undefined;

  // 模型未匹配时，按已注册的 Provider 依次尝试
  if (!provider) {
    const allProviders = providerRegistry.list();
    if (allProviders.length > 0) {
      provider = allProviders[0];
    }
  }

  // DB 中无 Provider 时，从环境变量检测创建
  if (!provider) {
    const envProviders = detectUnifiedProviders();
    const envProvider = envProviders[0];

    if (envProvider) {
      provider = providerRegistry.getOrCreate(envProvider.providerType, {
        apiKey: envProvider.apiKey || '',
        baseUrl: envProvider.baseUrl,
        model: envProvider.model || currentModel,
      });

      if (envProvider.apiKey) {
        provider.setApiKey?.(envProvider.apiKey);
      }
    }
  }

  if (!provider) {
    throw new Error('未找到可用的 API Provider，请在 .env 中配置 API 密钥');
  }

  const inner = toolManager.getInner();
  inner.loadBuiltinTools();
  const registry = inner.getRegistry();

  const llmClient = new ToolAwareClient(
    provider,
    registry as unknown as import('@modules/ai').ToolRegistry,
    null
  );

  chatManager.setLLMClient(llmClient);
  // 无条件设置工具注册表（含 null）：保证 streamMessageFlow 能明确感知工具状态，
  // 而非静默退化 —— 工具缺失时应能看到 warning 而非"模型想调工具却无工具"
  chatManager.setToolRegistry(registry);
  // P0-1: 装配权限管理器 —— 激活 ChatManager 工具执行点权限检查（工具执行审批链路）
  // 2026-11-11：**仅缺失才装配**。`/permissions mode` 在首个对话前可能已装配一个
  // （并把进程默认档设好）；此处无条件覆盖会丢掉那次设置，且让命令与判定不再是同一实例。
  // 2026-11-26：必须用**进程唯一实例**。此前在此 `createPermissionManager()` 另建一个
  // ⇒ 规则 HTTP API（增删查 / simulate）读单例，执行链读这个影子实例，两边各持一份
  // `tool_rules.json` 内存快照（仅 30s 惰性轮询刷新）⇒ 写/删规则后"模拟 deny、执行 allow"。
  // 详见 dev_docs/20261126/权限规则同源修复方案-20261126.md。
  if (!chatManager.getPermissionManager()) {
    chatManager.setPermissionManager(PermissionManager.getInstance());
  }

  await chatManager.initialize();
}

/** 读取「任务分工 → quick」模型（无配置 ⇒ null） */
export async function resolveQuickModel(): Promise<string | null> {
  const { ModelRouter } = await import('@modules/ai/modelRouter.js');
  return ModelRouter.getInstance().resolve('quick');
}

/** 自动检测 PDCA 阶段 */
export async function detectPhase(
  content: string
): Promise<PhaseContext | undefined> {
  const { detectPhase } = await import('@modules/ai');
  return detectPhase(content);
}

/** 取聊天路由键（`RouteKey.CHAT`） */
export async function getChatRouteKey(): Promise<RouteKey> {
  const { RouteKey } = await import('@modules/ai');
  return RouteKey.CHAT;
}
