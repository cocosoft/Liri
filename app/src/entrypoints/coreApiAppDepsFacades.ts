// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 组合根注入包的**惰性门面**（2026-11-24，R00-003 收口）。
 *
 * 背景：`CoreAPIImpl`（service 层）不得静态依赖 app 层，原先若干方法在 service 侧
 * `await import('@modules/…')` ⇒ 形成静态正则看不见的跨层盲区（R00-003）。
 * 现把"取值"下沉为 `CoreApiAppDeps`（D-227 既有缝），由**入口层**装配注入。
 *
 * 本文件把这些门面的**实现**集中一处：
 * - `registerCoreApiAppDeps()`（`BootPipelineIntegrator`）用它装配；
 * - 直接调用 handler 的契约测试也可用同一实现构造 deps（避免测试里复制一份门面逻辑）。
 *
 * ⚠️ 全部是**每次调用再 `import()`**：保持原先"按叶子加载"的时机 —— 既不在启动期拉起重依赖，
 * 也不把 dream/skills 这类整条桶面带进 HTTP 冷路径。
 */

import type { AutoReplyPort } from '@openliri/service/runtime/api/autoReplyPorts';
import type { SemanticStorePort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
import type { BuddyOpsPort } from '@openliri/service/runtime/api/buddyOpsPorts';
import type { CommandsOpsPort } from '@openliri/service/runtime/api/commandsOpsPorts';
import type { A2APort } from '@openliri/service/runtime/api/a2aPorts';
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
import type { BridgePort } from '@openliri/service/runtime/api/bridgePorts';
import type {
  WorkspaceOpsPort,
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
import { isTerminalState } from '@modules/types/a2a';
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';
import type {
  ArtifactKindDto,
  ProjectArtifactDto,
  ProjectArtifactStorePort,
  ProjectOpsPort,
  ProjectRequirementCoverageDto,
} from '@openliri/service/runtime/api/projectOpsPorts';
export {
  createPluginAdminPortFacade,
  createToolsPortFacade,
} from './coreApiAppAuxFacades';
export { createWorkspaceOpsFacade } from './workspaceOpsFacade';

export function createCommandsOpsFacade(): (
  chatManager?: unknown
) => CommandsOpsPort {
  return (chatManager?: unknown) => ({
    listCommands: async () => {
      const { getCommandManager } = await import('@modules/commands');
      return getCommandManager().getAllCommands();
    },
    executeCommand: async (command: string, sessionId?: string) => {
      const { commandExecutor } =
        await import('@modules/commands/executor/CommandExecutor.js');
      // 2026-10-22：会话级命令需要 `context.sessionId` + `context.chatManager`
      // （如 brief 取本会话消息）；未传时保持旧的"空 context"调用形态。
      const context: Parameters<typeof commandExecutor.execute>[1] = {};
      if (sessionId) context.sessionId = sessionId;
      if (chatManager) context.chatManager = chatManager as never;
      return commandExecutor.execute(command, context);
    },
  });
}

/** 知识库文档 provider 门面（`CoreApiAppDeps.knowledgeDocsProvider`） */
export function createKnowledgeDocsFacade() {
  return {
    buildIndex: async () => {
      const { knowledgeDocsProvider } =
        await import('@modules/docs/FileDocsProvider');
      return knowledgeDocsProvider.buildIndex();
    },
    clearCache: async () => {
      const { knowledgeDocsProvider } =
        await import('@modules/docs/FileDocsProvider');
      knowledgeDocsProvider.clearCache();
    },
  };
}

/** 梦境运维门面（`CoreApiAppDeps.dreamOps`） */
export function createDreamOpsFacade() {
  return {
    listCycles: async (params: unknown) => {
      const dreamPersistence = await import('@modules/dream/DreamPersistence');
      return new dreamPersistence.DreamPersistence().listCycles(
        params as never
      );
    },
    queryCycles: async (filter: unknown) => {
      const { getDreamCycleDb } = await import('@modules/dream/DreamCycleDb');
      const db = await getDreamCycleDb();
      const [cycles, stats] = await Promise.all([
        db.queryCycles(filter as never),
        db.aggregateCycles(filter as never),
      ]);
      return { cycles, stats };
    },
    getCycle: async (cycleId: string) => {
      const dreamPersistence = await import('@modules/dream/DreamPersistence');
      return new dreamPersistence.DreamPersistence().getCycle(cycleId);
    },
    readMetrics: async () => {
      const { readMetrics } = await import('@modules/dream/DreamMetrics');
      return readMetrics();
    },
  };
}

/** 自动回复运行时门面（`CoreApiAppDeps.autoReplyOps`） */
export function createAutoReplyOpsFacade(): () => Promise<AutoReplyPort> {
  return async () => {
    // A6-2a：业务实现已迁入 `@openliri/auto-reply` 包，本门面只做组合根取值。
    const { autoReplyEngine, getPreChatAutoReplyStats, mergeAutoReplyStats } =
      await import('@openliri/auto-reply');
    return {
      getAllRules: () => autoReplyEngine.getAllRules(),
      // M3（2026-12-06）：引擎统计 + 渠道预处理统计（命中/跳过 + 最近事件）
      getStats: () =>
        mergeAutoReplyStats(
          autoReplyEngine.getStats(),
          getPreChatAutoReplyStats()
        ),
      registerRule: (rule) => autoReplyEngine.registerRule(rule as never),
      updateRule: (ruleId, updates) =>
        autoReplyEngine.updateRule(ruleId, updates as never),
      deleteRule: (ruleId) => autoReplyEngine.deleteRule(ruleId),
      // M1（2026-12-06）：渠道入站预处理只在命中且确有文本时短路（空回复视为未命中，防发空消息）
      process: async (message, channel, sender) => {
        const result = await autoReplyEngine.process(message, channel, sender);
        return result.handled &&
          typeof result.response === 'string' &&
          result.response.trim().length > 0
          ? { handled: true, response: result.response }
          : { handled: false };
      },
    };
  };
}

/** Buddy 运维门面（`CoreApiAppDeps.buddyOps`） */
export function createBuddyOpsFacade(): () => BuddyOpsPort {
  return () => {
    /** `@modules/buddy` barrel 与子模块取用 */
    const buddyModule = async () => import('@modules/buddy');

    return {
      // 2026-11-25 契约收口 A：返回「伙伴快照」（骨骼/灵魂 + 由累计经验派生的
      // level/experience/experienceToNext）⇒ 前端不再出现 undefined/NaN
      getBuddyCompanion: async () =>
        (await buddyModule()).getCompanionSnapshot(),
      executeBuddyInteraction: async (
        companion: unknown,
        action: string,
        locale?: string
      ) => {
        const { InteractionManager, recordBuddyInteraction } =
          await buddyModule();
        const manager = new InteractionManager();
        // companion 为 getBuddyCompanion 回传的**真对象** ⇒ 边界收窄；
        // action 原为字面量联合（原码直接透传）⇒ 边界收窄；
        // 返回值以 Record 暴露（调用方需展开/JSON）⇒ 同上（app interface 无隐式索引签名）
        const result = (await manager.execute(
          companion as never,
          action as never,
          { locale }
        )) as never;
        // 服务端记账（互动次数 + 经验）——与梦境/任务同一真源（buddy-growth.json）
        await recordBuddyInteraction();
        return result;
      },
      loadBuddyGrowthState: async () =>
        (
          await import('@modules/buddy/growthPersistence')
        ).loadGrowthState() as never,
      // 2026-11-25：伙伴类型 / 名字 / 性格由用户维护（写 config 真源）
      updateBuddyCompanion: async (patch: Record<string, unknown>) =>
        (await buddyModule()).updateCompanionProfile(patch as never) as never,
    };
  };
}
/** 2026-12-27（P1-2）：AI-VFS 挂载注册表只读门面（infrastructure handler 不再动态导入 app） */
export function createVfsMountRegistryFacade(): () => Promise<{
  has(name: string): boolean;
}> {
  return async () => {
    const { vfsMountRegistry } =
      await import('@modules/vfs/VfsMountRegistry.js');
    return { has: (name: string) => vfsMountRegistry.has(name) };
  };
}

/** 2026-12-27（P1-2）：资源治理器快照门面（DTO 与既有 HTTP 字段逐字一致） */
export function createResourceGovernorSnapshotFacade(): () => Promise<{
  enabled: boolean;
  limit: number;
  inflightCount: number;
  observedPeakInflight: number;
  observedLimitHits: number;
}> {
  return async () => {
    const { getResourceGovernor } = await import('@modules/resourceGovernor');
    const governor = getResourceGovernor();
    return {
      enabled: governor.enabled,
      limit: governor.limit,
      inflightCount: governor.count(),
      observedPeakInflight: governor.observedPeakInflight,
      observedLimitHits: governor.observedLimitHits,
    };
  };
}

/** 2026-12-27（P1-2）：模块启停快照门面（/v1/app/info 使用） */
export function createModuleEnablementSnapshotFacade(): () => Promise<unknown> {
  return async () => {
    const { moduleRegistry } = await import('../modules/ModuleRegistry');
    return moduleRegistry.getModuleEnablementSnapshot();
  };
}
/** 2026-12-27（P1-2）：沙箱运维门面（infrastructure handler 不再动态导入 @modules/sandbox） */
export function createSandboxOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/sandboxOpsPorts').SandboxOpsPort
> {
  return async () => {
    const sandbox = await import('@modules/sandbox');
    return {
      readLandlockConfig: () => sandbox.readLandlockConfig(),
      isEvalBashLandlockForced: () => sandbox.isEvalBashLandlockForced(),
      detectLinux: () => sandbox.LandlockDetector.detect(),
      detectMac: () => sandbox.detectMacOSSandboxCapability(),
      detectWindows: () => sandbox.detectWindowsSandboxCapability(),
      resolveLandlockHelperPath: () => sandbox.resolveLandlockHelperPath(),
      clearDetectorCaches: () => {
        sandbox.LandlockDetector.clearCache();
        sandbox.clearMacOSSandboxCapabilityCache();
        sandbox.clearWindowsSandboxCapabilityCache();
      },
    };
  };
}
/** 2026-12-27（P1-2）：Git 上下文快照门面（runtime -> context 收口） */
export function createGitContextSnapshotFacade(): () => Promise<{
  isGitRepo: boolean;
  status: {
    branch: string | null;
    mainBranch: string | null;
    status: string | null;
    recentCommits: string | null;
    userName: string | null;
  } | null;
}> {
  return async () => {
    const { getGitContextService } =
      await import('@modules/context/GitContextService');
    const git = getGitContextService();
    const isGitRepo = await git.isGitRepository();
    if (!isGitRepo) {
      return { isGitRepo: false, status: null };
    }
    return { isGitRepo: true, status: await git.getGitStatus() };
  };
}

/** 2026-12-27（P1-2）：PathGuard 指标门面（runtime -> chat 收口其中 1 个文件） */
export function createPathGuardOpsFacade(): () => Promise<{
  getMetrics(): Promise<Record<string, unknown>>;
  resetMetrics(): Promise<void>;
}> {
  return async () => {
    const { getPathGuardMetrics, resetPathGuardMetrics } =
      await import('@modules/chat/services/PathGuardService');
    return {
      getMetrics: async () => getPathGuardMetrics(),
      resetMetrics: async () => {
        resetPathGuardMetrics();
      },
    };
  };
}

/** 2026-12-31：工具调用诊断快照门面（runtime -> tools 收口） */
export function createToolMetricsOpsFacade(): () => Promise<{
  getSnapshot(): Promise<Record<string, unknown>>;
}> {
  return async () => {
    const { getToolInvocationDiagnosticsSnapshot } =
      await import('@modules/tools');
    return {
      getSnapshot: async () =>
        getToolInvocationDiagnosticsSnapshot() as unknown as Record<
          string,
          unknown
        >,
    };
  };
}

export function createProjectOpsFacade(): () => Promise<ProjectOpsPort> {
  return async () => {
    return {
      getProjectHistory: async (
        projectId: string,
        since?: string | undefined,
        limit?: number | undefined
      ) => {
        // P1（2026-11-14）：`project` 已迁 `packages/project`，走别名动态导入
        const { createProjectHistoryStore } =
          await import('@modules/project/ProjectHistoryStore');
        return createProjectHistoryStore(projectId).getGrouped(since, limit);
      },

      getProjectRequirements: async (
        projectId: string,
        projectsDir?: string
      ): Promise<ProjectRequirementCoverageDto[]> => {
        const { createRequirementTracker } =
          await import('@modules/project/RequirementTracker');
        return createRequirementTracker(projectId, projectsDir).checkCoverage();
      },

      // ---- `project` 域静态面（2026-09-30 台账 D-117）----
      getProjectArtifactStore: async (
        storeDir: string
      ): Promise<ProjectArtifactStorePort> => {
        // P1（2026-11-14）：`project` 已迁 `packages/project`，走别名动态导入
        const { ProjectArtifactStore } =
          await import('@modules/project/ProjectArtifactStore');
        const store = new ProjectArtifactStore(storeDir);
        // 句柄方法保持 app 侧**同步**形态（规则 37）
        return {
          list: (projectId: string, kind?: ArtifactKindDto) =>
            store.list(projectId, kind),
          save: (artifact: ProjectArtifactDto) => store.save(artifact),
          delete: (projectId: string, artifactId: string) =>
            store.delete(projectId, artifactId),
        };
      },
      parseProjectRulesFile: async (rulesPath: string) => {
        const { ProjectContextService } =
          await import('@modules/project/ProjectContextService');
        return ProjectContextService.parseRulesFile(rulesPath);
      },
      persistImplicitEngine: async (
        projectId: string,
        text: string,
        projectsDir: string
      ) => {
        const { ImplicitEngineHook } =
          await import('@modules/project/ImplicitEngineHook');
        return ImplicitEngineHook.persist(projectId, text, projectsDir);
      },
      migrateLegacyFiles: async () => {
        const { migrateLegacyFiles } =
          await import('@modules/project/MigrationService');
        return migrateLegacyFiles();
      },
      migrateWorktrees: async (
        worktrees: Array<Record<string, unknown>>,
        workspaceId?: string
      ) => {
        const { migrateWorktrees } =
          await import('@modules/project/MigrationService');
        return migrateWorktrees(worktrees as never, workspaceId);
      },
      migrateLegacyWorkspaces: async () => {
        const { createProjectStore } =
          await import('@modules/workspace/ProjectStore');
        const { WorkItemStore } =
          await import('@modules/workspace/WorkItemStore');
        const { migrateLegacyWorkspaces } =
          await import('@modules/workspace/LegacyWorkspaceMigration');
        const { resolveDataDir } = await import('@openliri/infra/environment');
        const dataDir = resolveDataDir();
        return migrateLegacyWorkspaces({
          store: createProjectStore(dataDir, new WorkItemStore(dataDir)),
        });
      },
    };
  };
}
/** 2026-12-27（P1-2 切片 7）：聊天请求归一化门面（infrastructure -> ai/chat 收口） */
export function createChatRequestOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/chatRequestOpsPorts').ChatRequestOpsPort
> {
  return async () => {
    const { resolveModelIdentifier } =
      await import('@modules/ai/models/resolveModelIdentifier');
    const {
      isWorkMode,
      applyWorkModeToSystemPrompt,
      isChatMode,
      resolveChatMode,
      isAutonomyMode,
    } = await import('@modules/chat');
    return {
      resolveModelIdentifier: async (model) => {
        const resolved = await resolveModelIdentifier(model);
        return { model: resolved.model };
      },
      isWorkMode: (value) => isWorkMode(value),
      applyWorkModeToSystemPrompt: (systemPrompt, mode, options) =>
        applyWorkModeToSystemPrompt(
          systemPrompt,
          mode as never,
          options as never
        ),
      isChatMode: (value) => isChatMode(value),
      resolveChatMode: (raw) => resolveChatMode(raw),
      isAutonomyMode: (value) => isAutonomyMode(value),
    };
  };
}
/** 2026-12-27（P1-2 切片 8）：A2A 对外面端口门面（runtime -> agent 收口） */
export function createA2APortFacade(): () => Promise<A2APort> {
  return async () => {
    const {
      getAgentRegistry,
      buildAgentCard,
      computeAgentCardEtag,
      a2aTaskStore,
      A2A_PROTOCOL_VERSION,
    } = await import('@modules/agent');

    return {
      // 折叠"取注册表 → buildAgentCard → 算 etag"三步为**一个投影方法**
      buildCard: (baseUrl: string) => {
        const definitions = getAgentRegistry().listAll();
        const card = buildAgentCard(definitions, {
          baseUrl,
          version: A2A_PROTOCOL_VERSION,
        });
        return {
          card,
          etag: computeAgentCardEtag(card),
          agentCount: definitions.length,
        };
      },
      getAgentSystemPrompt: (agentId: string) =>
        getAgentRegistry().getAgent(agentId)?.systemPrompt,
      createTask: () => a2aTaskStore.create(),
      completeTask: (taskId, state, artifacts, message, metadata) =>
        a2aTaskStore.complete(taskId, state, artifacts, message, metadata),
      getTask: (taskId: string) => a2aTaskStore.get(taskId),
      // T4 批次 B：显式判定终态（而非捕获 `cancel` 抛错）—— 避免异常作为控制流、避免消息匹配（CS02/CS03）
      listTasks: () => a2aTaskStore.list(),
      cancelTask: (taskId: string) => {
        const task = a2aTaskStore.get(taskId);
        if (!task) return { ok: false as const, reason: 'not_found' as const };
        if (isTerminalState(task.status.state)) {
          return { ok: false as const, reason: 'not_cancelable' as const };
        }
        return { ok: true as const, task: a2aTaskStore.cancel(taskId) };
      },
      // T4 批次 C：SSE 流的事件源（`taskStore` 内订阅/广播；退订函数幂等）
      subscribeTask: (taskId, listener) =>
        a2aTaskStore.subscribe(taskId, listener),
    };
  };
}

/** 2026-12-27（P1-2 切片 8）：fast-mode 状态解析门面（runtime -> agent 收口） */
export function createFastModeStateFacade(): (input: {
  globalConfig?: unknown;
}) => Promise<{ enabled: boolean }> {
  return async (input) => {
    const { resolveFastModeState } =
      await import('@modules/agent/fast-mode/index.js');
    const state = resolveFastModeState(input as never);
    return { enabled: state.enabled };
  };
}

export function createBridgePortFacade(): () => Promise<BridgePort> {
  return async () => {
    const { createWorkspaceGit } =
      await import('@modules/workspaces/WorkspaceGit.js');
    const { pruneOrphanWorktrees } =
      await import('@modules/workspaces/WorkspacePruner.js');

    return {
      createWorktreeManager: ({ baseDir }) => {
        const manager = createWorkspaceGit({ baseDir });
        return {
          createWorktree: async (sessionId: string) => {
            const info = await manager.createWorktree(sessionId);
            // 最小投影：BridgeMain 只读 worktreePath
            return { worktreePath: info.worktreePath };
          },
          removeWorktree: async (sessionId: string) => {
            await manager.removeWorktree(sessionId);
          },
          clearAllWorktrees: async () => {
            await manager.clearAllWorktrees();
          },
        };
      },
      pruneOrphanWorktrees: (gitRoot: string, options) =>
        pruneOrphanWorktrees(gitRoot, options),
    };
  };
}

/** 2026-12-27（P1-2 切片 9）：工作空间注册表查询门面（runtime -> workspaces 收口） */
export function createWorkspaceStorageOpsFacade(): () => Promise<{
  listWorkspaceEntries(): Promise<
    Array<{
      id: string;
      name: string;
      path: string;
      description: string | undefined;
      createdAt: string;
      updatedAt: string;
    }>
  >;
  getWorkspacePath(workspaceId: string): Promise<string | null>;
  deleteWorkspace(path: string): Promise<void>;
}> {
  return async () => {
    const storage = async () => import('@modules/workspaces/WorkspaceStorage');
    return {
      listWorkspaceEntries: async () => {
        const { buildEntries } = await storage();
        const entries = await buildEntries();
        return entries.map((e) => ({
          id: e.meta.id,
          name: e.name,
          path: e.path,
          description: e.meta.description,
          createdAt: e.meta.createdAt,
          updatedAt: e.meta.updatedAt,
        }));
      },
      getWorkspacePath: async (workspaceId) => {
        const { buildEntries } = await storage();
        const entries = await buildEntries();
        const entry = entries.find((e) => e.meta.id === workspaceId);
        return entry ? entry.path : null;
      },
      deleteWorkspace: async (path) => {
        const { deleteWorkspace } = await storage();
        await deleteWorkspace(path);
      },
    };
  };
}
/** 2026-12-27（P1-2 切片 10）：会话工作目录解析门面（runtime -> chat 收口） */
export function createWorkspaceSessionInfoOpsFacade(): () => Promise<{
  resolveRegisteredSessionWorkspaceInfo(
    sessionId?: string
  ):
    | Omit<import('../runtime/api/CoreAPI').SessionWorkspaceInfo, 'isStreaming'>
    | undefined;
  resolveSessionWorkspaceInfoFromMetadata(input: {
    sessionId: string;
    metadata: Record<string, unknown> | undefined;
  }): Omit<
    import('../runtime/api/CoreAPI').SessionWorkspaceInfo,
    'isStreaming'
  >;
}> {
  return async () => {
    const {
      resolveRegisteredSessionWorkspaceInfo,
      resolveSessionWorkspaceInfoFromMetadata,
    } = await import('@modules/chat/manager/workspacePath');
    return {
      resolveRegisteredSessionWorkspaceInfo,
      resolveSessionWorkspaceInfoFromMetadata,
    };
  };
}

/** 2026-12-27（P1-2 切片 10）：内核会话观测门面（runtime -> chat 收口） */
export function createKernelObservationOpsFacade(): () => Promise<{
  observeSession(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservation;
    liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
  } | null>;
  observeSessionMeta(
    sessionId: string
  ): Promise<import('@modules/session').SessionObservationMeta | null>;
  observeSessionLite(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservationMeta;
    liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
  } | null>;
}> {
  return async () => {
    const { getSharedKernelRuntimeProvider } =
      await import('@modules/chat/manager/kernelRuntimeProvider');
    return {
      observeSession: (sessionId) =>
        getSharedKernelRuntimeProvider().observeSession(sessionId),
      observeSessionMeta: (sessionId) =>
        getSharedKernelRuntimeProvider().observeSessionMeta(sessionId),
      observeSessionLite: (sessionId) =>
        getSharedKernelRuntimeProvider().observeSessionLite(sessionId),
    };
  };
}

/** 2026-12-27（P1-2 切片 10）：chatStream 运行时能力门面（runtime -> chat 收口） */
export function createChatStreamRuntimeFacade(): () => Promise<
  import('../runtime/api/chatStreamOps').ChatStreamRuntimePort
> {
  return async () => {
    const { computeUnifiedDiff, eventNotificationService } =
      await import('@modules/chat');
    return {
      computeUnifiedDiff: (oldContent, newContent, filePath, context) =>
        computeUnifiedDiff(oldContent, newContent, filePath, context),
      onToolCompleted: (handler) => {
        eventNotificationService.on('tool:completed', handler as never);
      },
      offToolCompleted: (handler) => {
        eventNotificationService.off('tool:completed', handler as never);
      },
    };
  };
}

export function createToolVisibilityOpsFacade(): () => Promise<
  import('../runtime/api/sessionAgentOps').ToolVisibilityOps
> {
  return async () => {
    const {
      resolveToolVisibilityReport,
      attachToolDescriptions,
      isKnownToolCategory,
      readToolVisibilityOverrides,
      readToolSurfaceProfile,
    } = await import('@modules/tools');
    return {
      resolveToolVisibilityReport: (input) =>
        resolveToolVisibilityReport(input as never),
      attachToolDescriptions: (reports, descriptions) =>
        attachToolDescriptions(reports, descriptions),
      isKnownToolCategory: (value) => isKnownToolCategory(value),
      readToolVisibilityOverrides: () => readToolVisibilityOverrides(),
      readToolSurfaceProfile: () => readToolSurfaceProfile(),
    };
  };
}
/** 2026-12-27（P1-2 切片 13）：租户清除编排门面（按需加载入口层 tenantPurge） */
export function createTenantPurgeFacade(): () => Promise<{
  purgeTenant(
    tenantId: string
  ): Promise<import('../runtime/tenantPurgeContract').TenantPurgeReport>;
}> {
  return async () => {
    const { purgeTenant } = await import('./tenantPurge');
    return { purgeTenant };
  };
}
/** 2026-12-27（P1-2 切片 14）：查询运维端口门面（runtime -> query 收口，按需加载入口层实现） */
export function createQueryOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/queryOpsPorts').QueryOpsPort
> {
  return async () => {
    const { createQueryOpsPort } = await import('./queryOpsPortImpl');
    return createQueryOpsPort();
  };
}
/** 2026-12-27（P1-2 切片 15）：技能运维端口门面（runtime -> skills 收口） */
export function createSkillsOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/skillsOpsPorts').SkillsOpsPort
> {
  return async () => {
    const { createSkillsOpsPort } = await import('./skillsOpsPortImpl');
    return createSkillsOpsPort();
  };
}

/** 2026-12-27（P1-2 切片 15）：技能辅助能力门面（runtime -> skills 收口） */
export function createSkillsHelperOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/skillsOpsPorts').SkillsHelperOps
> {
  return async () => {
    const {
      resolveClawHubSkillAdapter,
      validateSkillIdViaModules,
      sanitizeSkillIdViaModules,
      skillMdRequiresApprovalViaModules,
      parseSkillFrontmatterViaModules,
    } = await import('./skillsOpsPortImpl');
    return {
      getClawHubSkillAdapter: () => resolveClawHubSkillAdapter() as never,
      validateSkillId: (id) => validateSkillIdViaModules(id),
      sanitizeSkillId: (name) => sanitizeSkillIdViaModules(name),
      skillMdRequiresApproval: (text) =>
        skillMdRequiresApprovalViaModules(text),
      parseSkillFrontmatter: (content) =>
        parseSkillFrontmatterViaModules(content),
    };
  };
}
/** 2026-12-27（P1-2 切片 16）：任务运维端口门面（runtime -> tasks 收口） */
export function createTaskOpsFacade(): () => Promise<
  import('@openliri/service/runtime/api/taskOpsPorts').TaskOpsPort
> {
  return async () => {
    const { createTaskOpsPort } = await import('./taskOpsPortImpl');
    return createTaskOpsPort();
  };
}

/** 2026-12-27（P1-2 切片 16）：代理任务执行门面（runtime -> tasks 收口） */
export function createAgentTaskOpsFacade(): () => Promise<{
  executeAgentTask(
    params: import('../runtime/api/CoreAPI').AgentTaskParams,
    coordinator: import('@openliri/service/runtime/coordinator').Coordinator
  ): Promise<import('../runtime/api/CoreAPI').AgentResult>;
}> {
  return async () => {
    const { executeAgentTask } = await import('./agentTaskOpsImpl');
    return { executeAgentTask };
  };
}
/** 2026-12-27（P1-2 切片 17）：AI 运维端口门面（runtime -> ai 收口） */
export function createAiOpsFacade(): () => Promise<
  import('@openliri/service/ports/aiOpsPorts').AiOpsPort
> {
  return async () => {
    const { createAiOpsPort } = await import('./aiOpsPortImpl');
    return createAiOpsPort();
  };
}

/** 2026-12-27（P1-2 切片 17）：语义存储创建门面（runtime -> ai 收口） */
export function createSemanticStoreOpsFacade(): () => Promise<{
  createSemanticStore(
    indexDir: string
  ): Promise<
    import('@openliri/service/runtime/api/knowledgeOpsPorts').SemanticStorePort
  >;
}> {
  return async () => ({ createSemanticStore });
}

/** 2026-12-27（P1-2 切片 17）：LLM 对话 AI 依赖门面（runtime -> ai 收口） */
export function createLlmChatAiFacade(): () => Promise<
  import('../runtime/api/llmChatOps').LlmChatAiOps
> {
  return async () => {
    const mod = await import('./llmChatAiOpsImpl');
    return {
      bootstrapLlmClient: mod.bootstrapLlmClient,
      resolveQuickModel: mod.resolveQuickModel,
      detectPhase: mod.detectPhase,
      getChatRouteKey: mod.getChatRouteKey,
    };
  };
}

/** W5/W6：官方扩展管理门面（runtime -> extension 收口；安装/授权/卸载/诊断） */
export function createWorkbenchExtensionAdminFacade(): () => Promise<
  import('../runtime/api/coreApiAppDepsTypes').WorkbenchExtensionAdminPort
> {
  let cached: Promise<
    import('../runtime/api/coreApiAppDepsTypes').WorkbenchExtensionAdminPort
  > | null = null;
  const build = async (): Promise<
    import('../runtime/api/coreApiAppDepsTypes').WorkbenchExtensionAdminPort
  > => {
    const [{ resolvePyappHome }, { join, resolve }] = await Promise.all([
      import('@openliri/infra/environment'),
      import('node:path'),
    ]);
    const [
      { workbenchExtensionHost },
      { ExtensionMarketplace },
      { ExtensionInstallService },
    ] = await Promise.all([
      import('../extension/WorkbenchExtensionHost'),
      import('../extension/ExtensionMarketplace'),
      import('../extension/ExtensionInstallService'),
    ]);
    const extensionsRoot =
      process.env['LIRI_EXTENSIONS_ROOT']?.trim() ||
      resolve(import.meta.dir, '../../../extensions');
    const { parsePublisherPublicKeys, EXTENSION_PUBLISHER_KEYS_ENV } =
      await import('../extension/PublisherKeyConfig');
    const publisherPublicKeys = parsePublisherPublicKeys(
      process.env[EXTENSION_PUBLISHER_KEYS_ENV]
    );
    const marketplace = new ExtensionMarketplace(workbenchExtensionHost, {
      requireSignature: true,
      ...(publisherPublicKeys ? { publisherPublicKeys } : {}),
    });
    const service = new ExtensionInstallService(
      workbenchExtensionHost,
      marketplace,
      { extensionsRoot }
    );
    const storageBaseDir = join(resolvePyappHome(), 'plugin-data');
    return {
      listCatalog: () => service.listCatalog(),
      installOfficial: (id) => service.installOfficial(id),
      approve: (id) => service.approve(id),
      updateOfficial: (id) => service.updateOfficial(id),
      rollbackOfficial: (id) => service.rollbackOfficial(id),
      installFromSource: (source) => service.installFromSource(source),
      inspectExtensionSource: (source) => service.inspectSource(source),
      enable: (id) => service.enable(id),
      disable: (id) => service.disable(id),
      uninstall: (id, options) =>
        service.uninstall(id, {
          purgeData: options?.purgeData === true,
          storageBaseDir,
        }),
      getDiagnostics: () => service.getDiagnostics(),
      readOfficialUiAsset: (id, assetPath) =>
        service.readUiAsset(id, assetPath),
      getExtensionStorage: async (id, key) => {
        const { ExtensionStorage } =
          await import('../extension/ExtensionStorage');
        return new ExtensionStorage(storageBaseDir, id).get(key);
      },
      setExtensionStorage: async (id, key, value) => {
        const { ExtensionStorage } =
          await import('../extension/ExtensionStorage');
        await new ExtensionStorage(storageBaseDir, id).set(key, value);
      },
      deleteExtensionStorage: async (id, key) => {
        const { ExtensionStorage } =
          await import('../extension/ExtensionStorage');
        return new ExtensionStorage(storageBaseDir, id).delete(key);
      },
      listExtensionStorage: async (id) => {
        const { ExtensionStorage } =
          await import('../extension/ExtensionStorage');
        return new ExtensionStorage(storageBaseDir, id).list();
      },
      buildFeedbackPreview: async (input) => {
        const { buildExtensionFeedbackBundle } =
          await import('../extension/ExtensionFeedback');
        return buildExtensionFeedbackBundle({
          extensionDiagnostics: service.getDiagnostics(),
          events: input.events,
          ...(input.note ? { note: input.note } : {}),
          ...(input.maxEvents !== undefined
            ? { maxEvents: input.maxEvents }
            : {}),
        });
      },
      listExtensionFeedback: async () => {
        const { ExtensionFeedbackInbox } =
          await import('../extension/ExtensionFeedbackInbox');
        const inbox = new ExtensionFeedbackInbox(
          join(resolvePyappHome(), 'extension-feedback')
        );
        return inbox.list();
      },
      readExtensionFeedback: async (id) => {
        const { ExtensionFeedbackInbox } =
          await import('../extension/ExtensionFeedbackInbox');
        const inbox = new ExtensionFeedbackInbox(
          join(resolvePyappHome(), 'extension-feedback')
        );
        const json = await inbox.read(id);
        return json === null ? null : { id, json };
      },
      deleteExtensionFeedback: async (id) => {
        const { ExtensionFeedbackInbox } =
          await import('../extension/ExtensionFeedbackInbox');
        const inbox = new ExtensionFeedbackInbox(
          join(resolvePyappHome(), 'extension-feedback')
        );
        return inbox.delete(id);
      },
      createFeedbackCandidate: async (id) => {
        const [
          { ExtensionFeedbackInbox },
          { buildFeedbackBadcaseCandidate },
          { LearningCandidateStore },
        ] = await Promise.all([
          import('../extension/ExtensionFeedbackInbox'),
          import('../extension/ExtensionFeedbackBadcase'),
          import('../tasks/evolution/learningCandidates'),
        ]);
        const inbox = new ExtensionFeedbackInbox(
          join(resolvePyappHome(), 'extension-feedback')
        );
        const raw = await inbox.read(id);
        if (raw === null) {
          return { ok: false, errors: [`feedback not found: ${id}`] };
        }
        const built = buildFeedbackBadcaseCandidate(id, raw);
        if (!built.ok) return built;
        const store = new LearningCandidateStore();
        const result = store.save(built.candidate);
        return { ok: true, id: built.candidate.id, result };
      },
      saveExtensionFeedback: async (input) => {
        const [{ buildExtensionFeedbackBundle }, { ExtensionFeedbackInbox }] =
          await Promise.all([
            import('../extension/ExtensionFeedback'),
            import('../extension/ExtensionFeedbackInbox'),
          ]);
        const bundle = buildExtensionFeedbackBundle({
          extensionDiagnostics: service.getDiagnostics(),
          events: input.events,
          ...(input.note ? { note: input.note } : {}),
          ...(input.maxEvents !== undefined
            ? { maxEvents: input.maxEvents }
            : {}),
        });
        const inbox = new ExtensionFeedbackInbox(
          join(resolvePyappHome(), 'extension-feedback')
        );
        const saved = await inbox.save(bundle.json);
        return {
          ...saved,
          eventCount: bundle.eventCount,
          hit: bundle.hit,
        };
      },
    };
  };
  return () => {
    cached ??= build();
    return cached;
  };
}

/** 语义存储创建实现（P1-2 切片17 自 semanticStoreOpsImpl 迁回，保持按需动态导入边界） */
export async function createSemanticStore(
  indexDir: string
): Promise<SemanticStorePort> {
  const { SemanticStore } = await import('@openliri/knowledge/semantic/store');
  const { globalEmbeddingManager } = await import('@modules/ai');
  await globalEmbeddingManager.initialize();
  const store = new SemanticStore(
    indexDir,
    globalEmbeddingManager.getIdentity()
  );
  await store.load();
  return store;
}
