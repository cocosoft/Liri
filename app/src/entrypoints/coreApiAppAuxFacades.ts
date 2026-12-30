/**
 * PluginAdmin/Tools 组合根门面（P2 切片 51 / issue #1806 自 coreApiAppDepsFacades.ts 抽出）
 */
import { feature as buildFeature } from 'bun:bundle';
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';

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
    ): Promise<{ found: boolean; capabilities: unknown }> => {
      const loaded = pluginSystem.getPlugin(pluginId);
      if (loaded) {
        // 已加载插件即使未声明 capabilities 也属于旧清单，保留 legacy 默认语义
        return { found: true, capabilities: loaded.manifest?.capabilities };
      }

      const { readFileSync } = await import('node:fs');
      const { resolveInstalledPluginManifestPath } =
        await import('@openliri/plugins/utils/pluginManifestLookup');
      const manifestPath = resolveInstalledPluginManifestPath(
        pluginId,
        undefined
      );
      if (!manifestPath) return { found: false, capabilities: undefined };
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const base =
          parsed &&
          typeof parsed === 'object' &&
          typeof (parsed as { plugin?: unknown }).plugin === 'object' &&
          (parsed as { plugin?: unknown }).plugin !== null
            ? (parsed as { plugin: Record<string, unknown> }).plugin
            : (parsed as Record<string, unknown>);
        return { found: true, capabilities: base?.['capabilities'] };
      } catch {
        // @ignore-catch — 清单损坏 ⇒ 视为缺失，不臆造 legacy tools 声明
        return { found: false, capabilities: undefined };
      }
    };

    /** 能力状态（读）：declared 来自清单，granted 是**展示视角**（见 readMergedCapabilityGrants） */
    const capabilityStateOf = async (pluginId: string) => {
      const {
        resolvePluginCapabilities,
        readMergedCapabilityGrants,
        PLUGIN_CAPABILITIES_IMPLEMENTED,
      } = await import('@openliri/plugins/utils/pluginCapabilities');
      // #2343：未安装/清单缺失时 declared 为空（不臆造 legacy tools），也不授予能力
      const declaredInfo = await declaredCapabilitiesOf(pluginId);
      const decision = resolvePluginCapabilities(
        pluginId,
        declaredInfo.found ? declaredInfo.capabilities : []
      );
      const grantedSet = declaredInfo.found
        ? readMergedCapabilityGrants(pluginId)
        : new Set<string>();
      const available = [...PLUGIN_CAPABILITIES_IMPLEMENTED] as string[];
      const displayOrder = [...new Set([...decision.declared, ...available])];
      return {
        pluginId,
        declared: [...decision.declared],
        granted: displayOrder.filter((cap) => grantedSet.has(cap)),
        missing: [...decision.missing],
        unimplemented: [...decision.unimplemented],
        available,
        enforced: decision.enforced,
      };
    };

    return {
      // 市场
      searchMarket: async (params: {
        query: string;
        page: number;
        pageSize: number;
      }) => pluginMarketplace.searchSynced(params),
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
      retryTimedOutPendingSdkPlugins: async () => {
        const timedOut = pluginSystem
          .getPendingSdkPlugins()
          .filter((plugin) => plugin.timedOut);
        for (const plugin of timedOut) {
          await pluginSystem.retryPendingSdkPlugin(plugin.pluginId);
        }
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
        const mediaModule = buildFeature('DROP_MEDIA')
          ? null
          : await import('@openliri/tool-media');
        if (!mediaModule) {
          throw new Error('media pack is not included in this build');
        }
        const tool = mediaModule.createVideoGenerateTool();
        // 保持原 handler 行为：`async: true` + 空 ctx（原为 `{} as unknown as ToolUseContext`）
        return tool.execute(
          { ...args, async: true },
          {} as unknown as Parameters<typeof tool.execute>[1]
        );
      },
      cancelVideoTask: async (taskId: string) => {
        const mediaModule = buildFeature('DROP_MEDIA')
          ? null
          : await import('@openliri/tool-media');
        if (!mediaModule) return;
        mediaModule.VideoGenerateTool.cancelTask(taskId);
      },
    };
  };
}
/** 2026-12-27（P1-2 切片 11）：工具可见性报表门面（runtime -> tools 收口） */
