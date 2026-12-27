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
