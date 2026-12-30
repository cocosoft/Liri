/**
 * SPI 装配：runtime/channels/session/tool-agent/evals 端口段（P3-3 #1824/#1829 自 spiWiring.ts 抽出）
 */
import type { SpiRegistrationContainer } from './spiWiringCore';

export async function registerTailSpis(
  container: SpiRegistrationContainer
): Promise<void> {
  const { markSpiRegistered } = await import('@openliri/kernel/spi');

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

  // ---- session 工具结果缓存端口（2026-12-27，issue #290）----
  // 剪枝路径在 service 层删除会话后需清理 ToolResultRegistry 的会话级结果/轮次；
  // 同 toolScopePort 经推送注入，避免 service → app/tool 反向依赖。
  {
    const { registerToolResultSessionDisposer } =
      await import('@modules/session/toolResultSessionPort');
    const { toolResultRegistry } =
      await import('@modules/tool/ToolResultRegistry.js');
    registerToolResultSessionDisposer(toolResultRegistry);
  }

  // ---- session 定时修剪项目台账清理端口（Issue #1759）----
  {
    const { registerPrunedSessionCleanup } =
      await import('@modules/session/prunedSessionCleanupPort');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    registerPrunedSessionCleanup({
      cleanupDeletedSession: async (sessionId, metadata) => {
        // #2454：定时修剪删除会话后清理持久投影缓存
        try {
          const { clearSessionProjectionCache } = await import(
            '@modules/infrastructure/http/handlers/session-log-projection-cache'
          );
          await clearSessionProjectionCache(sessionId);
        } catch {
          // @ignore-catch — 缓存清理失败不阻断会话修剪主流程
        }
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
