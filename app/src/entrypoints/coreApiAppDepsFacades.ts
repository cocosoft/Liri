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
} from '@openliri/service/runtime/api/projectOpsPorts';

/** 命令端口工厂（`CoreApiAppDeps.commandsOps`） */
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
    branch: string;
    mainBranch: string;
    status: string;
    recentCommits: string;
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
/** 2026-12-27（P1-2 切片 6）：插件管理端口门面（runtime -> plugins 收口） */
export function createPluginAdminPortFacade(): () => Promise<PluginAdminPort> {
  return async () => {
    const { pluginSystem, NpmDistributor } = await import('@modules/plugins');
    const { pluginMarketplace } = await import('@openliri/plugins/marketplace');
    const { PLUGIN_CATEGORIES } =
      await import('@openliri/plugins/categories/PluginCategories');

    /**
     * 取清单里的**能力声明**：优先已加载插件的 manifest（与闸门读到的是同一份），
     * 未加载则回退到安装目录的 `plugin.json`；都没有 ⇒ `undefined`（判定层按旧清单默认处理）。
     */
    const declaredCapabilitiesOf = async (
      pluginId: string
    ): Promise<unknown> => {
      const loaded = pluginSystem.getPlugin(pluginId);
      const inMemory = loaded?.manifest?.capabilities;
      if (inMemory !== undefined) return inMemory;

      const { existsSync, readFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { resolvePluginsInstalledDir } =
        await import('@openliri/infra/environment');
      const dir = loaded?.path ?? join(resolvePluginsInstalledDir(), pluginId);
      const manifestPath = join(dir, 'plugin.json');
      if (!existsSync(manifestPath)) return undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const base =
          parsed &&
          typeof parsed === 'object' &&
          typeof (parsed as { plugin?: unknown }).plugin === 'object' &&
          (parsed as { plugin?: unknown }).plugin !== null
            ? (parsed as { plugin: Record<string, unknown> }).plugin
            : (parsed as Record<string, unknown>);
        return base?.['capabilities'];
      } catch {
        // @ignore-catch — 清单损坏 ⇒ 交给判定层按"未声明"处理（不在这里造默认值）
        return undefined;
      }
    };

    /** 能力状态（读）：declared 来自清单，granted 是**展示视角**（见 readMergedCapabilityGrants） */
    const capabilityStateOf = async (pluginId: string) => {
      const {
        resolvePluginCapabilities,
        readMergedCapabilityGrants,
        PLUGIN_CAPABILITIES_IMPLEMENTED,
      } = await import('@openliri/plugins/utils/pluginCapabilities');
      const declared = await declaredCapabilitiesOf(pluginId);
      const decision = resolvePluginCapabilities(pluginId, declared);
      const grantedSet = readMergedCapabilityGrants(pluginId);
      return {
        pluginId,
        declared: [...decision.declared],
        granted: decision.declared.filter((cap) => grantedSet.has(cap)),
        missing: [...decision.missing],
        unimplemented: [...decision.unimplemented],
        available: [...PLUGIN_CAPABILITIES_IMPLEMENTED] as string[],
        enforced: decision.enforced,
      };
    };

    return {
      // 市场
      searchMarket: async (params: {
        query: string;
        page: number;
        pageSize: number;
      }) => pluginMarketplace.search(params),
      getMarketCategories: async () => pluginMarketplace.getCategories(),
      getMarketPlugin: async (pluginId: string) =>
        pluginMarketplace.getPlugin(pluginId),
      getMarketPluginVersions: async (pluginId: string) =>
        pluginMarketplace.getPluginVersions(pluginId),

      // 插件系统
      getPluginInfoList: async () => pluginSystem.getPluginInfoList(),
      // 2026-10-26：插件配置项（唯一事实源 = PluginConfigManager；schema 来自已加载清单）
      getPluginConfig: async (pluginId: string) => {
        const { buildPluginConfigView, extractPluginConfigSchema } =
          await import('@openliri/plugins/utils/pluginConfigValues');
        return buildPluginConfigView(
          pluginId,
          extractPluginConfigSchema(pluginSystem.getPlugin(pluginId)?.manifest),
          pluginSystem.getPluginConfig(pluginId) as Record<string, unknown>
        );
      },
      setPluginConfig: async (
        pluginId: string,
        values: Record<string, unknown>
      ) => {
        const {
          buildPluginConfigView,
          extractPluginConfigSchema,
          validatePluginConfigPatch,
        } = await import('@openliri/plugins/utils/pluginConfigValues');
        const schema = extractPluginConfigSchema(
          pluginSystem.getPlugin(pluginId)?.manifest
        );
        const stored = pluginSystem.getPluginConfig(pluginId) as Record<
          string,
          unknown
        >;
        const result = validatePluginConfigPatch(schema, stored, values);
        if (!result.ok) return { ok: false as const, errors: result.errors };

        // 写入走 `PluginSystem.setPluginConfig`（与 CLI 同一条公开 API，避免各自直捅 manager）
        pluginSystem.setPluginConfig(pluginId, { ...stored, ...result.values });
        return {
          ok: true as const,
          config: buildPluginConfigView(
            pluginId,
            schema,
            pluginSystem.getPluginConfig(pluginId) as Record<string, unknown>
          ),
        };
      },
      getPluginCapabilityState: async (pluginId: string) =>
        capabilityStateOf(pluginId),
      setPluginCapabilityGrants: async (
        pluginId: string,
        granted: string[]
      ) => {
        const { writeCapabilityGrants } =
          await import('@openliri/plugins/utils/pluginCapabilityGrantsStore');
        writeCapabilityGrants(pluginId, granted);
        return capabilityStateOf(pluginId);
      },
      checkPendingSdkTimeouts: async () => {
        pluginSystem.checkPendingSdkTimeouts();
      },
      getPendingSdkPlugins: async () => pluginSystem.getPendingSdkPlugins(),
      loadPlugin: async (pluginId: string) => pluginSystem.loadPlugin(pluginId),
      stopAndUnloadPlugin: async (pluginId: string) => {
        await pluginSystem.stopPlugin(pluginId);
        await pluginSystem.unloadPlugin(pluginId);
      },

      // npm 分发（与原实现一致：每次**新建实例**）
      listInstalledPackages: async () => new NpmDistributor().listInstalled(),
      installPackage: async (packageName: string) =>
        new NpmDistributor().install(packageName),
      removePackage: async (packageName: string) =>
        new NpmDistributor().remove(packageName),

      // 分类常量
      getPluginCategories: async () => PLUGIN_CATEGORIES,
    };
  };
}

/** 2026-12-27（P1-2 切片 6）：项目运维端口门面（runtime -> project 收口） */
export function createProjectOpsFacade(): () => Promise<ProjectOpsPort> {
  return async () => {
    return {
      getProjectHistory: async (
        projectId: string,
        since?: string | undefined
      ) => {
        // P1（2026-11-14）：`project` 已迁 `packages/project`，走别名动态导入
        const { createProjectHistoryStore } =
          await import('@modules/project/ProjectHistoryStore');
        return createProjectHistoryStore(projectId).getGrouped(since);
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
      applyWorkModeToSystemPrompt: (systemPrompt, mode) =>
        applyWorkModeToSystemPrompt(systemPrompt, mode as never),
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
/** 2026-12-27（P1-2 切片 9）：工作空间运维端口门面（runtime -> workspaces / workspace 收口） */
export function createWorkspaceOpsFacade(): () => Promise<WorkspaceOpsPort> {
  return async () => {
    /** `@modules/core/paths` 取用（原调用点由 handler 自行 `resolveDataDir()`） */
    const paths = async () => import('@openliri/infra/environment');

    return {
      listProjectItemArtifacts: async (projectId: string) => {
        const { ProjectItemStore } =
          await import('@modules/workspace/ProjectItemStore');
        const { resolveDataDir } = await paths();
        const store = new ProjectItemStore(projectId, resolveDataDir());
        try {
          await store.initialize();
          return await store.list('artifact');
        } finally {
          // 原调用点在 finally 中 `close()` ⇒ 内聚于此（逐字保持"始终关闭"语义）
          await store.close().catch(() => {});
        }
      },
      getProjectStore: async () => {
        const { createProjectStore } =
          await import('@modules/workspace/ProjectStore');
        const { WorkItemStore } =
          await import('@modules/workspace/WorkItemStore');
        const { resolveDataDir } = await paths();
        const store = createProjectStore(
          resolveDataDir(),
          new WorkItemStore(resolveDataDir())
        );
        // 句柄：`get` 在 app 侧为**同步** ⇒ 保持同步（规则 37）
        // P4 追加 `list` / `create` / `update` / `delete`（`project-handlers` 需要）
        return {
          get: (projectId: string) => store.get(projectId),
          list: (workspaceId: string) => store.list(workspaceId),
          create: (data: Record<string, unknown>) =>
            store.create(data as never),
          update: (projectId: string, updates: Record<string, unknown>) =>
            store.update(projectId, updates as never),
          delete: (projectId: string) => store.delete(projectId),
          // P0-1（2026-12-05）：`pdcaIds` 唯一写入口（同步读改写）
          addPdca: (projectId: string, pdcaId: string) =>
            store.addPdca(projectId, pdcaId),
          attachSession: (projectId: string, sessionId: string) =>
            store.attachSession(projectId, sessionId),
          detachSession: (projectId: string, sessionId: string) =>
            store.detachSession(projectId, sessionId),
          insertSessionBefore: (
            projectId: string,
            sessionId: string,
            beforeSessionId?: string
          ) => store.insertSessionBefore(projectId, sessionId, beforeSessionId),
          listSessionIds: (projectId: string) =>
            store.listSessionIds(projectId),
          // §九（2026-11-03）：只改指向，不搬文件；最小投影供 handler 用
          relocate: (projectId: string, sandboxPath: string) => {
            const result = store.relocate(projectId, sandboxPath);
            if (!result) return null;
            return {
              sandboxPath: result.project.sandboxPath ?? sandboxPath,
              previousPath: result.previousPath,
              noop: result.noop,
            };
          },
        };
      },
      workspaceFileStat: async (rootDir: string, targetPath: string) => {
        const mod = await import('@modules/workspaces');
        return mod.statWorkspaceFile(rootDir, targetPath);
      },
      workspaceFileReadText: async (
        rootDir: string,
        targetPath: string,
        options?: { offset?: number; limit?: number }
      ) => {
        const mod = await import('@modules/workspaces');
        return mod.readWorkspaceFileText(rootDir, targetPath, options);
      },
      workspaceFileReadBytes: async (
        rootDir: string,
        targetPath: string,
        options?: { offset?: number; length?: number }
      ) => {
        const mod = await import('@modules/workspaces');
        return mod.readWorkspaceFileBytes(rootDir, targetPath, options);
      },
      listWorkspaceDirectory: async (rootDir: string, targetPath?: string) => {
        const mod = await import('@modules/workspaces');
        return mod.listWorkspaceDirectory(rootDir, targetPath);
      },
      searchWorkspaceFiles: async (
        rootDir: string,
        request: {
          query: string;
          limit?: number;
          includeHidden?: boolean;
          respectGitignore?: boolean;
        }
      ) => {
        const mod = await import('@modules/workspaces');
        return mod.searchWorkspaceFiles(rootDir, request);
      },
      workspacePathVersion: (rootDir: string, targetPath?: string) =>
        import('@modules/workspaces').then((m) =>
          m.getWorkspacePathVersion(rootDir, targetPath)
        ),
      projectWorktrees: (repoPath: string) =>
        import('@modules/workspace/ProjectWorktrees').then((m) =>
          m.listProjectWorktrees(repoPath)
        ),
      projectWorktreeHandoff: (repoPath: string, worktreePath: string) =>
        import('@modules/workspace/ProjectWorktrees').then((m) =>
          m.handoffProjectWorktree(repoPath, worktreePath)
        ),
      projectWorktreeRemove: (
        repoPath: string,
        worktreePath: string,
        options?: { snapshot?: boolean; blockedReason?: string }
      ) =>
        import('@modules/workspace/ProjectWorktrees').then((m) =>
          m.removeProjectWorktree(repoPath, worktreePath, options)
        ),
      projectWorktreeAction: (
        repoPath: string,
        worktreePath: string,
        action: string
      ) =>
        import('@modules/workspace/ProjectWorktrees').then((m) =>
          m.runProjectWorktreeAction(repoPath, worktreePath, action)
        ),
      directoryPickerList: (targetPath?: string) =>
        import('@modules/workspace/DirectoryPicker').then((m) =>
          m.listDirectories(targetPath)
        ),
      directoryPickerCreate: (parentPath: string, name: string) =>
        import('@modules/workspace/DirectoryPicker').then((m) =>
          m.createDirectory(parentPath, name)
        ),

      // ---- P4（2 文件；2026-09-30 台账 D-116）----
      getProjectItemStore: async (
        projectId: string
      ): Promise<ProjectItemStorePort> => {
        const { ProjectItemStore } =
          await import('@modules/workspace/ProjectItemStore');
        const { resolveDataDir } = await paths();
        const store = new ProjectItemStore(projectId, resolveDataDir());
        // 句柄方法保持 app 侧**异步**形态（走 SQLite）
        return {
          initialize: () => store.initialize(),
          close: () => store.close(),
          needsMigration: () => store.needsMigration(),
          migrateFromLegacy: () => store.migrateFromLegacy(),
          list: (kind) => store.list(kind),
          upsert: (item) => store.upsert(item),
          delete: (id: string) => store.delete(id),
        };
      },

      // ---- P1（5 文件 / 5 处；2026-09-30 台账 D-113）----
      analyzeBottlenecks: async (steps: unknown) => {
        const { bottleneckAnalyzer } =
          await import('@modules/workspace/BottleneckAnalyzer');
        return bottleneckAnalyzer.analyze(steps as never);
      },
      getAgentRoleStore: async (): Promise<AgentRoleStorePort> => {
        const { getAgentRoleStore } =
          await import('@modules/workspace/AgentRoleStore');
        const store = getAgentRoleStore();
        return {
          listAll: () => store.listAll(),
          getByAgentId: (agentId: string) => store.getByAgentId(agentId),
          insert: (data: Record<string, unknown>) =>
            store.insert(data as never),
          update: async (id: string, data: Record<string, unknown>) => {
            await store.update(id, data as never);
          },
          delete: async (id: string) => {
            await store.delete(id);
          },
        };
      },
      // 台账 S24 ①（2026-10-08）：工作流模板落盘 store 经端口取用（避免 service→app 静态倒挂）
      getWorkflowTemplateStore:
        async (): Promise<WorkflowTemplateStorePort> => {
          const { getWorkflowTemplateStore } =
            await import('@modules/workspace/WorkflowTemplateStore');
          const store = getWorkflowTemplateStore();
          return {
            list: () => store.list(),
            get: (id: string) => store.get(id),
            upsert: (template) => store.upsert(template),
            updateIfUnchanged: (template, expectedUpdatedAt) =>
              store.updateIfUnchanged(template, expectedUpdatedAt),
            incrementUsage: (id: string) => store.incrementUsage(id),
            remove: (id: string) => store.remove(id),
          };
        },
      // P0-2(a)（2026-10-08）：模板执行入口 —— 装配 + seam 执行（均为动态 import ⇒ 无 service→app 静态倒挂）
      runWorkflowTemplate: async (
        templateId: string,
        params: Record<string, unknown>,
        sessionId?: string
      ): Promise<WorkflowTemplateRunOutcomeDto> => {
        const [
          { runWorkflowTemplate },
          { getWorkflowTemplateStore },
          { getWorkflowEngine, createRunRecordCollector },
        ] = await Promise.all([
          import('@modules/workspace'),
          import('@modules/workspace/WorkflowTemplateStore'),
          import('@openliri/workflow'),
        ]);
        // Phase 3 Task 3-1：带 sessionId 的 HTTP 运行/重跑复用 4 类 run 事件实时落盘，
        // 使新 run 可见于 `GET /v1/workflows/runs`（旧 run 不变）。
        const collector = sessionId
          ? createRunRecordCollector({ sessionId })
          : undefined;
        try {
          return await runWorkflowTemplate(
            templateId,
            params,
            {
              getTemplate: (id: string) => getWorkflowTemplateStore().get(id),
              execute: (
                workflowName: string,
                p: Record<string, unknown>,
                options?: { sessionId?: string }
              ) =>
                getWorkflowEngine().execute(workflowName, p, {
                  ...(collector ? { observer: collector.observer } : {}),
                  ...(options?.sessionId
                    ? { stepContext: { sessionId: options.sessionId } }
                    : {}),
                }),
            },
            sessionId
          );
        } finally {
          await collector?.drain();
        }
      },
      getTeamStore: async (teamsDir: string): Promise<TeamStorePort> => {
        const { createTeamStore } =
          await import('@modules/workspace/TeamStore');
        const store = createTeamStore(teamsDir);
        // 句柄方法保持 app 侧**同步**形态（规则 37）
        return {
          list: (workspaceId: string) => store.list(workspaceId),
          create: (data: Record<string, unknown>) =>
            store.create(data as never),
          get: (teamId: string) => store.get(teamId),
          update: (teamId: string, data: Record<string, unknown>) =>
            store.update(teamId, data as never),
          delete: (teamId: string) => store.delete(teamId),
          addMember: (teamId: string, data: Record<string, unknown>) =>
            store.addMember(teamId, data as never),
          removeMember: (teamId: string, memberId: string) =>
            store.removeMember(teamId, memberId),
          updateMemberRole: (teamId: string, memberId: string, role: unknown) =>
            store.updateMemberRole(teamId, memberId, role as never),
        };
      },
      getOrchIntelligence: async (): Promise<OrchIntelligencePort> => {
        const {
          changeImpactAnalyzer,
          riskDetector,
          decisionClassifier,
          escalationManager,
          resourceScheduler,
        } = await import('@modules/workspace/OrchIntelligence');
        // 5 个单例**原样暴露**（句柄方法保持同步形态，规则 37）
        return {
          changeImpactAnalyzer: {
            analyze: (changedFiles: unknown, changedContent: string) =>
              changeImpactAnalyzer.analyze(
                changedFiles as never,
                changedContent
              ),
          },
          riskDetector: {
            detect: (
              title: string,
              description: string,
              changedFiles: unknown
            ) => riskDetector.detect(title, description, changedFiles as never),
            getRiskSummary: (risks: unknown) =>
              riskDetector.getRiskSummary(risks as never),
          },
          decisionClassifier: {
            classify: (
              title: string,
              description: string,
              impactResult: unknown,
              risks: unknown
            ) =>
              decisionClassifier.classify(
                title,
                description,
                impactResult as never,
                risks as never
              ),
          },
          escalationManager: {
            recordEscalation: (
              workItemId: string,
              type: string,
              description: string,
              suggestedDirection: string
            ) =>
              escalationManager.recordEscalation(
                workItemId,
                type as never,
                description,
                suggestedDirection
              ),
            shouldEscalate: (workItemId: string, type: string) =>
              escalationManager.shouldEscalate(workItemId, type as never),
            getEscalationAdvice: (workItemId: string) =>
              escalationManager.getEscalationAdvice(workItemId),
            getActiveEscalations: () =>
              escalationManager.getActiveEscalations(),
          },
          resourceScheduler: {
            requestResource: (
              workItemId: string,
              resources: unknown,
              priority: number
            ) =>
              resourceScheduler.requestResource(
                workItemId,
                resources as never,
                priority
              ),
            // B4（2026-12-06）：与 requestResource 对称，工作项结束时释放资源锁
            releaseResource: (resource, workItemId) =>
              resourceScheduler.releaseResource(resource, workItemId),
            getResourceStatus: () => resourceScheduler.getResourceStatus(),
          },
        };
      },

      // ---- P2（6 文件 / 11 处；2026-09-30 台账 D-114）/ P3 扩展（台账 D-115）----
      getWorkspaceContext: async (
        wsPath: string
      ): Promise<WorkspaceContextPort> => {
        const { createLiriConfigManager } =
          await import('@modules/workspace/LiriConfigManager');
        const { createWorkItemStore } =
          await import('@modules/workspace/WorkItemStore');
        const { createChangeSetStore } =
          await import('@modules/workspace/ChangeSetStore');
        const { createProjectStore } =
          await import('@modules/workspace/ProjectStore');
        // ⚠️ 保留原调用点的**同一实例**耦合（manager → workItemStore → projectStore）
        const manager = createLiriConfigManager(wsPath);
        const workItemStore = createWorkItemStore(manager.dir, manager);
        const changeSetStore = createChangeSetStore(manager.dir);
        const projectStore = createProjectStore(manager.dir, workItemStore);
        return {
          dir: manager.dir,
          loadConfig: () => manager.loadConfig() as never,
          updateConfig: (partial: Record<string, unknown>) =>
            manager.updateConfig(partial as never),
          init: () => manager.init(),
          detect: () => manager.detect(),
          getSummary: () => manager.getSummary(),
          loadRules: () => manager.loadRules(),
          saveRules: (content: string) => manager.saveRules(content),
          getWorkItemStore: () => ({
            get: (id: string) => workItemStore.get(id) as never,
            list: (workspaceId: string) =>
              workItemStore.list(workspaceId) as never,
            create: (data: Record<string, unknown>) =>
              workItemStore.create(data as never) as never,
            update: (id: string, data: Record<string, unknown>) =>
              workItemStore.update(id, data as never) as never,
            // 2026-10-23：`DELETE /v1/workspaces/:id/items/:itemId` 所需（此前端口未暴露）
            delete: (id: string) => workItemStore.delete(id),
          }),
          getChangeSetStore: () => ({
            listByWorkItem: (workItemId: string) =>
              changeSetStore.listByWorkItem(workItemId),
            create: (params: Record<string, unknown>) =>
              changeSetStore.create(params as never),
            get: (id: string) => changeSetStore.get(id),
            recordFileChange: (
              changesetId: string,
              path: string,
              change: string,
              additions?: number,
              deletions?: number
            ) =>
              changeSetStore.recordFileChange(
                changesetId,
                path,
                change as never,
                additions,
                deletions
              ),
            updateStatus: (id: string, status: string) =>
              changeSetStore.updateStatus(id, status as never),
            getSummary: (changesetId: string) =>
              changeSetStore.getSummary(changesetId),
          }),
          getProjectStore: () => ({
            list: (workspaceId: string) => projectStore.list(workspaceId),
            create: (params: Record<string, unknown>) =>
              projectStore.create(params as never),
            get: (projectId: string) => projectStore.get(projectId),
            update: (projectId: string, updates: Record<string, unknown>) =>
              projectStore.update(projectId, updates as never),
            delete: (projectId: string) => projectStore.delete(projectId),
            buildBoard: (projectId: string) =>
              projectStore.buildBoard(projectId),
            getRules: (projectId: string) => projectStore.getRules(projectId),
            saveRules: (projectId: string, content: string) =>
              projectStore.saveRules(projectId, content),
            getTemplates: () => projectStore.getTemplates(),
            createWorkItemFromTemplate: (
              projectId: string,
              params: Record<string, unknown>
            ) =>
              projectStore.createWorkItemFromTemplate(
                projectId,
                params as never
              ),
          }),
        };
      },
      getCouncilEngine: async (): Promise<CouncilEnginePort> => {
        const { getCouncilEngine } =
          await import('@modules/workspace/CouncilEngine');
        const engine = getCouncilEngine();
        // 句柄方法保持 app 侧**同步**形态（规则 37）
        return {
          createSession: (
            workspaceId: string,
            topic: string,
            context: unknown,
            agents: unknown,
            options: { maxRounds: number }
          ) =>
            engine.createSession(
              workspaceId,
              topic,
              context as never,
              agents as never,
              options
            ) as never,
          getSession: (sessionId: string) =>
            engine.getSession(sessionId) as never,
          getActiveSessionsByWorkspace: (workspaceId: string) =>
            engine.getActiveSessionsByWorkspace(workspaceId),
        };
      },
      setCouncilEmitter: async (
        cb: (event: { sessionId: string }) => void
      ): Promise<void> => {
        const { setCouncilEmitter } =
          await import('@modules/workspace/CouncilEngine');
        setCouncilEmitter(cb as never);
      },
      runCouncilDebate: async (sessionId: string): Promise<void> => {
        // T2-8 / `✅-17`（2026-10-13，形态 A）：编排**主循环**只读上报 `RUNNING` → `SETTLED`
        // （**不**承载"锁定"裁决；受 `STATE_PROJECTION_BROADCAST` 门控，默认关 ⇒ 零行为变更）。
        const { publishOrchestrationProjection } =
          await import('@openliri/infra/state/engine/orchestrationProjection');
        publishOrchestrationProjection({ primitive: 'RUNNING', sessionId });
        try {
          // A10（2026-10-06）：走单一构造点 —— 原 `new CouncilOrchestrator(getCouncilEngine())`
          const { getCouncilOrchestrator } =
            await import('@modules/workspace/CouncilOrchestrator');
          await getCouncilOrchestrator().runDebate(sessionId);
        } finally {
          // 终态**如实**上报（成功/失败/抛错皆落 `SETTLED`；原语不区分成败 —— §4.3）
          publishOrchestrationProjection({ primitive: 'SETTLED', sessionId });
        }
      },
      emitCouncilEvent: async (event: unknown): Promise<void> => {
        const { getCouncilEngine } =
          await import('@modules/workspace/CouncilEngine');
        const engine = getCouncilEngine() as unknown as {
          emit?: (e: unknown) => void;
        };
        // 保留原 `typeof emit === 'function'` 守卫（`emit` 非公开声明方法）
        engine.emit?.(event);
      },
      getRuleEngine: async (
        workspacePath?: string
      ): Promise<RuleEnginePort> => {
        const { getRuleEngine } = await import('@modules/workspace/RuleEngine');
        const engine = getRuleEngine(workspacePath);
        // 句柄方法保持 app 侧**同步**形态（规则 37）
        return {
          listRules: () => engine.listRules(),
          readRule: (specialization) => engine.readRule(specialization),
          writeRule: (specialization, content) =>
            engine.writeRule(specialization, content),
          appendRule: (specialization, content) =>
            engine.appendRule(specialization, content),
          loadRulesForWorkItem: (title, description, changedFiles) =>
            engine.loadRulesForWorkItem(title, description, changedFiles),
          getRulesOverview: () => engine.getRulesOverview(),
        };
      },

      // ---- P3（1 文件 / 6 能力面；2026-09-30 台账 D-115）----
      detectLiriDir: async (
        startPath: string
      ): Promise<LiriDetectionResultDto> => {
        const { detectLiriDir } =
          await import('@modules/workspace/LiriConfigManager');
        return detectLiriDir(startPath);
      },
      getTaskStore: async (): Promise<TaskStorePort> => {
        const { TaskStore } = await import('@modules/workspace/TaskStore');
        // 按**当次身份**取实例（租户级库 §6.1）：模块级常量会在载入时固定成某一个库，
        // 已认证请求将读写错误分区（原 `taskStore` 常量即此缺陷）。
        const taskStore = TaskStore.getInstance();
        // 句柄方法保持 app 侧**异步**形态（`TaskStore` 走 SQLite）
        return {
          initialize: () => taskStore.initialize(),
          listByWorkspace: (workspaceId: string) =>
            taskStore.listByWorkspace(workspaceId),
          listByProject: (projectId: string) =>
            taskStore.listByProject(projectId),
          listByStatus: (workspaceId: string, status) =>
            taskStore.listByStatus(workspaceId, status),
          get: (id: string) => taskStore.get(id),
          save: (node) => taskStore.save(node),
          update: (id: string, updates: Record<string, unknown>) =>
            taskStore.update(id, updates as never),
          delete: (id: string) => taskStore.delete(id),
          listChildren: (parentId: string) => taskStore.listChildren(parentId),
        };
      },
    };
  };
}
/** 2026-12-27（P1-2 切片 9）：Bridge 运行时端口门面（runtime -> workspaces 收口） */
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
      pruneOrphanWorktrees: (gitRoot: string) => pruneOrphanWorktrees(gitRoot),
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
}> {
  return async () => {
    const { getSharedKernelRuntimeProvider } =
      await import('@modules/chat/manager/kernelRuntimeProvider');
    return {
      observeSession: (sessionId) =>
        getSharedKernelRuntimeProvider().observeSession(sessionId),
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
/** 2026-12-27（P1-2 切片 11）：工具运行时端口门面（runtime -> tools 收口） */
export function createToolsPortFacade(): () => Promise<ToolsPort> {
  return async () => {
    const {
      getVideoTaskPersistence,
      getConverterEngine,
      getMediaTemplates,
      refreshAvailableSubagentTypeNames,
      getSpawnPauseState,
      setSpawnPaused,
      getAgentRunStore,
      resolveAgentToolInstance,
      BUILTIN_AGENTS,
    } = await import('@modules/tools');

    return {
      // 2026-10-01 D-192：媒体模板列表。`media-template-handlers.ts` 原先**静态**导入
      // `@modules/tools` 的 `getMediaTemplates`（service -> app 倒挂）；现按本文件既有模式
      // **动态**取用（仅 R00-003 可见），并对字段做最小投影。
      listMediaTemplates: async () =>
        getMediaTemplates()
          .list()
          .map((t) => ({
            templateId: t.templateId,
            name: t.name,
            type: t.type,
            category: t.category,
            thumbnailUrl: t.thumbnailUrl || null,
            promptTemplate: t.promptTemplate || null,
            requiresImage: t.requiresImage,
            sortOrder: t.sortOrder,
          })),
      // 2026-10-01 D-194：刷新「可用子代理类型名」快照（`agent-role-handlers` 原静态导入，
      // 角色变更后需重算工具 schema 可用清单）
      refreshAvailableSubagentTypeNames: async () =>
        refreshAvailableSubagentTypeNames(),
      // ---- 子代理控制（2026-10-01 D-199；原 `agent-control-handlers` 静态导入同一批符号）----
      getSpawnPauseState: () => getSpawnPauseState(),
      setSpawnPaused: (paused: boolean, reason?: string | undefined) =>
        setSpawnPaused(paused, reason),
      listAgentRuns: async () => getAgentRunStore().listRuns(),
      getActiveAgents: () =>
        resolveAgentToolInstance()?.getActiveAgents() ?? [],
      listBuiltinAgentTypes: () =>
        Object.entries(BUILTIN_AGENTS).map(([agentType, agent]) => ({
          agentType,
          name: agent.name,
          description: agent.description,
          supportBackground: agent.supportBackground,
        })),
      listPdcaRoles: async () => {
        const { PDCA_ROLES } = await import('@openliri/agent/pdcaRoles');
        return Object.values(PDCA_ROLES).map((role) => ({
          roleId: role.roleId,
          name: role.name,
          phase: role.phase,
          taskType: role.taskType,
          useTools: role.useTools,
        }));
      },
      // P2-3（2026-12-03）：内部编排角色（不可委派）同样经端口投影，避免 handler 直连 agent 模块
      listInternalAgentRoles: async () => {
        const { INTERNAL_AGENT_ROLES } =
          await import('@openliri/agent/internalRoles');
        return INTERNAL_AGENT_ROLES.map((role) => ({
          agentId: role.agentId,
          name: role.name,
          description: role.description,
        }));
      },
      stopAgent: (
        agentId: string,
        opts: {
          requesterSessionId?: string | undefined;
          privileged?: boolean | undefined;
        }
      ) => resolveAgentToolInstance()?.stopAgent(agentId, opts),
      isAgentToolAvailable: () => resolveAgentToolInstance() !== null,
      listVideoTasksBySourceImagePath: async (imagePath: string) =>
        getVideoTaskPersistence().listBySourceImagePath(imagePath),
      listVideoTasksByStatus: async (
        statuses: Array<'pending' | 'queued' | 'running' | 'completed'>,
        limit: number
      ) => getVideoTaskPersistence().listByStatus(statuses, limit),
      updateVideoTask: async (
        id: string,
        patch: {
          sourceImageUrl?: string | undefined;
          sourceImageId?: string | undefined;
          mode?: 'text-to-video' | 'image-to-video' | undefined;
        }
      ) => {
        getVideoTaskPersistence().update(id, patch);
      },
      // D-197：`video-task-handlers.ts` 剩余 3 个方法面（get / list / cleanupStaleTasks）
      getVideoTask: async (id: string) =>
        getVideoTaskPersistence().get(id) ?? null,
      listVideoTasks: async (limit: number) =>
        getVideoTaskPersistence().list(limit),
      cleanupStaleTasks: () => {
        getVideoTaskPersistence().cleanupStaleTasks();
      },

      detectFileInfo: async (fileName: string, size: number) =>
        getConverterEngine().getDetector().detect(fileName, size),
      convertContent: async (fileInfo: unknown, buffer: Buffer) =>
        // fileInfo 由 detectFileInfo 回传（不透明句柄）⇒ 此处唯一必要的收窄点
        getConverterEngine().convertContent(fileInfo as never, buffer),
      convertFile: async (filePath: string) =>
        getConverterEngine().convertFile(filePath),

      executeVideoGenerateTool: async (args: {
        prompt: unknown;
        imageUrl?: unknown;
        imagePath?: unknown;
        duration?: unknown;
        aspectRatio?: unknown;
        model?: unknown;
      }) => {
        const { createVideoGenerateTool } =
          await import('@openliri/tool-media');
        const tool = createVideoGenerateTool();
        // 保持原 handler 行为：`async: true` + 空 ctx（原为 `{} as unknown as ToolUseContext`）
        return tool.execute(
          { ...args, async: true },
          {} as unknown as Parameters<typeof tool.execute>[1]
        );
      },
      cancelVideoTask: async (taskId: string) => {
        const { VideoGenerateTool } = await import('@openliri/tool-media');
        VideoGenerateTool.cancelTask(taskId);
      },
    };
  };
}
/** 2026-12-27（P1-2 切片 11）：工具可见性报表门面（runtime -> tools 收口） */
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
  return async () => {
    const { createSemanticStore } = await import('./semanticStoreOpsImpl');
    return { createSemanticStore };
  };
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
