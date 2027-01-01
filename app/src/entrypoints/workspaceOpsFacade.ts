/**
 * WorkspaceOps 组合根门面（P2 切片 51 / issue #1806 自 coreApiAppDepsFacades.ts 抽出）
 */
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
import { resolveSessionWorkMode } from '@openliri/infra/utils/contracts/workMode';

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
          diagnoseProjectDirectories: () => store.diagnoseProjectDirectories(),
          cleanupProjectDirectories: (options?: { removeMissing?: boolean }) =>
            store.cleanupProjectDirectories(options),
          // #2832：批量项目排序（一次调用/一次广播）
          reorderProjects: (
            entries: Array<{
              id: string;
              sortOrder: number;
              expectedUpdatedAt?: string;
            }>
          ) => store.reorderProjects(entries),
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
          reconcileSessionIds: (
            desiredByProject: ReadonlyMap<string, readonly string[]>
          ) => store.reconcileSessionIds(desiredByProject),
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
              ) => {
                const sessionWorkMode = options?.sessionId
                  ? resolveSessionWorkMode(options.sessionId)
                  : undefined;
                return getWorkflowEngine().execute(workflowName, p, {
                  ...(collector ? { observer: collector.observer } : {}),
                  ...(options?.sessionId
                    ? {
                        stepContext: {
                          sessionId: options.sessionId,
                          ...(sessionWorkMode === 'plan'
                            ? {
                                policyContext: {
                                  workMode: 'plan' as const,
                                },
                              }
                            : {}),
                        },
                      }
                    : {}),
                });
              },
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
            // #2832：批量排序端口（与主 ProjectStore 门面一致）
            reorderProjects: (
              entries: Array<{
                id: string;
                sortOrder: number;
                expectedUpdatedAt?: string;
              }>
            ) => projectStore.reorderProjects(entries),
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
