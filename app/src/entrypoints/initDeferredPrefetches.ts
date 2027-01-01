/**
 * 延迟预加载任务实现（P2 切片 42 / issue #1793 自 init.ts 抽出）
 */
// @ts-ignore
import * as gracefulShutdownModule from '@openliri/infra/utils/gracefulShutdown';
import { getLogger } from '@openliri/infra/monitoring';
import { resolvePyappHome } from '@openliri/infra/environment';
import { globalEventBus } from '@openliri/kernel';

const { registerShutdownHandler } = gracefulShutdownModule as unknown as {
  gracefulShutdown: () => void;
  setupGracefulShutdown: () => void;
  registerShutdownHandler: (handler: () => void) => void;
};

const logger = getLogger('entrypoints:init');

const _knowledgeSubscriptions: { unsubscribe(): void }[] = [];

/**
 * 启动延迟预加载，不阻塞启动流�?
 * 优化：将重量级模块的加载延迟到应用启动后执行
 */
export async function runDeferredPrefetches(
  backgroundTimers: ReturnType<typeof setInterval>[]
): Promise<void> {
  try {
    // 并行执行多个延迟预加载任�?
    const prefetchTasks = [
      // 预加载工具系统（如果尚未加载�?
      (async () => {
        try {
          const { globalToolManager } = await import('../tools/index.js');
          if (globalToolManager) {
            globalToolManager.getTools(); // 触发工具加载
          }
        } catch (error) {
          // 忽略预加载错误
        }
      })(),

      // 预加载AI客户�?
      (async () => {
        try {
          await import('../ai/providers/OpenAIProvider.js');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 预加载治理管理器（仅在启用时）
      (async () => {
        try {
          const govCfg = await import('../../config/governance.json');
          if ((govCfg.default as { enabled?: boolean })?.enabled !== false) {
            await import('@modules/governance/managers/GovernanceManager');
          }
        } catch {
          // 配置文件加载失败或 governance 已禁用，跳过
        }
      })(),

      // 预加载沙箱管理器
      (async () => {
        try {
          await import('@modules/sandbox/SandboxManager');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 预加载历史管理器
      (async () => {
        try {
          await import('@openliri/infra/utils/history');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 预加载UI增强�?
      (async () => {
        try {
          await import('../ui/UIEnhancer.js');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 预加载会话网关（替代 SessionManager）
      (async () => {
        try {
          await import('@modules/session/SessionGateway.js');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 2026-11-24（P2 死轨摘除，CD01–CD06 取证）：原 `SessionStateBridge` 装配已删除 ——
      // 它订阅的 `session:activated/paused/resumed/archived/error` 在全仓**只有订阅方、
      // 无任何发布方**（生产零 emit），且它另建的 `SessionStateMachine` 实例与
      // `ChatManager`（`SessionRuntimeState`）各持一份、从不被读取 ⇒ 属死轨。
      // 真实生命周期由 `ChatManager` 的 start/finish/pause 单点驱动。

      // 启动 Chronos 后台维护（梦境定时任务 + 周期性清理）
      // 2026-10-01 D-169（装配反转）：梦境引擎与 buddy 域集成原由 chronos(infra) 主动
      // `new`/`init` ⇒ `chronos -> dream/buddy`（infra -> app）倒挂；现改由本入口（entry，
      // 组合根）装配后按端口注入 —— 上层模块的初始化时机不变，仍在此时启动。
      (async () => {
        try {
          const { startBackgroundHousekeeping, stopBackgroundHousekeeping } =
            await import('@openliri/infra/chronos/maintenance/ChronosBackgroundHousekeeping');
          const { DreamEngine } = await import('@modules/dream/DreamEngine.js');
          // BUG-9（2026-10-19）：把“是否存在活跃流式会话”注入空闲检测 ——
          // 长任务运行中不再被误判为空闲（此前只看 USER_INTERACTION）。
          const { getCoreAPI } = await import('../runtime/api/CoreAPIImpl.js');
          const { initBuddyDreamIntegration, initBuddyTaskGrowthIntegration } =
            await import('@modules/buddy/dreamIntegration');
          startBackgroundHousekeeping({
            createDreamEngine: () =>
              new DreamEngine(undefined, () => {
                try {
                  return getCoreAPI().getChatManager().hasActiveStreams();
                } catch {
                  // 早期 CoreAPI 未就绪 ⇒ 视为不忙（此时也尚无会话）
                  return false;
                }
              }),
            initBuddyDomainIntegrations: () => {
              initBuddyDreamIntegration();
              initBuddyTaskGrowthIntegration();
            },
          });
          registerShutdownHandler(() => stopBackgroundHousekeeping());

          // P2-1（2026-11-25 `.trae/specs/dream-buddy-wiring.md`）：伙伴读记忆端口。
          // 显式注入（未注入 ⇒ 伙伴不引用记忆）；数据源 = 长期记忆索引头部
          // （`MEMORY.md`，与系统提示注入同源），不做隐式全局单例、不伪造记忆。
          const { setBuddyMemoryPort, selectBuddyMemoryDigests } =
            await import('@modules/buddy/memoryPort');
          const { readMemoryIndexEntries } =
            await import('@openliri/infra/memory');
          setBuddyMemoryPort({
            getRecentMemories: async (limit, query) => {
              const fetchLimit = query?.trim()
                ? Math.max(limit * 4, 20)
                : limit;
              const entries = readMemoryIndexEntries({
                limit: fetchLimit,
              }).map((entry) => ({
                name: entry.name,
                description: entry.hook,
              }));
              return selectBuddyMemoryDigests(entries, limit, query);
            },
          });

          logger.info('Chronos 后台维护已启动（梦境定时任务 + 周期性清理）');
        } catch (error) {
          logger.debug('Chronos 后台维护启动失败（非关键）', { error });
        }
      })(),

      // issue #2643：query_logs / model_usage_logs 保留清理（启动执行一次 + 周期）
      (async () => {
        try {
          const { startAnalyticsRetentionSchedule } =
            await import('../bootstrap/analyticsRetentionBootstrap.js');
          startAnalyticsRetentionSchedule(backgroundTimers);
        } catch (error) {
          logger.debug('分析日志保留清理调度启动失败（非关键）', { error });
        }
      })(),

      // 启动制品保留（traces / checkpoints / snapshots / logs / transcripts / tool-results）
      //
      // 2026-11-04（附录 B1）：此前的唯一入口挂在 `SessionGateway.initialize()` 的修剪节拍里，
      // 而该方法既被 `if (this.pruner)` 包着、又是**懒调用**（实测启动后从未执行）⇒
      // `data/traces` 涨到 15.1 GB。现改为进程级幂等调度器，与网关生命周期解耦。
      (async () => {
        try {
          const { ensureArtifactRetentionScheduler } =
            await import('@modules/session/ArtifactRetention.js');
          ensureArtifactRetentionScheduler();
        } catch (error) {
          logger.debug('制品保留调度器启动失败（非关键）', { error });
        }
      })(),

      // 启动 SessionSupervisor 会话监管器（空闲检测 + 自动回收）
      (async () => {
        try {
          const { resolveSessionsDir } =
            await import('@openliri/infra/environment');
          const { StorageFactory, SessionStore, FileCheckpointStorage } =
            await import('@modules/session');
          const { UnifiedStorageAdapter } =
            await import('@modules/session/storage/UnifiedStorageAdapter.js');
          const { SessionSupervisor } =
            await import('@modules/session/maintenance/SessionSupervisor.js');
          const { createSupervisorStore } =
            await import('@modules/session/maintenance/SessionStoreAdapter.js');
          // P2：必须初始化存储并直接读盘，此前 new SessionGateway() 未 initialize ⇒
          // 内存 sessions 为空，监管器恒扫 0 条会话（接线但空转）。
          const storage =
            StorageFactory.createFileSystemStorage(resolveSessionsDir());
          await storage.initialize();
          const store = createSupervisorStore(
            new SessionStore({
              storage: new UnifiedStorageAdapter(storage),
            })
          );
          const supervisor = new SessionSupervisor(
            store,
            {
              resetPolicy: {
                mode: 'idle',
                idleMinutes: 30,
                preserveMetadata: true,
              },
            },
            // 联动清理被回收会话的检查点（按 sessionId 精确匹配，不匹配则无操作）
            (id: string) =>
              new FileCheckpointStorage().deleteSessionCheckpoints(id)
          );
          supervisor.start();
          (globalThis as Record<string, unknown>)['__sessionSupervisor'] =
            supervisor;
          registerShutdownHandler(() => {
            const sup = (globalThis as Record<string, unknown>)[
              '__sessionSupervisor'
            ];
            if (
              sup &&
              typeof (sup as Record<string, unknown>).dispose === 'function'
            ) {
              (sup as { dispose: () => void }).dispose();
            }
            void storage.close().catch((error: unknown) => {
              logger.warning('SessionSupervisor 存储关闭失败', { error });
            });
          });
          logger.info(
            'SessionSupervisor 已启动: 空闲检测 30min, 检查周期 5min'
          );
        } catch (error) {
          logger.warning('SessionSupervisor 启动失败，会话监管功能不可用', {
            error,
          });
        }
      })(),

      // 启动期一次性单向迁移（v0.5.0）：旧 v0/v1 会话先备份再迁移到 events.jsonl v2；
      // 之后运行时 100% 走内核唯一事实源，不再支持反向导出/双轨回退。
      (async () => {
        try {
          const { runStartupOneWayMigration } = await import(
            './sessionStartupMigration.js'
          );
          const report = await runStartupOneWayMigration();
          if (
            report.migrated > 0 ||
            report.failed > 0 ||
            report.lossy > 0
          ) {
            logger.info('启动期旧会话单向迁移完成', {
              migrated: report.migrated,
              skippedExisting: report.skippedExisting,
              failed: report.failed,
              // #2929：有损迁移可观测（数量 + 受影响 sessionId + warnings 摘要）
              lossy: report.lossy,
              lossySessionIds: report.lossySessionIds,
              lossyWarnings: report.lossyWarnings,
              backupDir: report.backupDir,
            });
          }
          if (report.lossy > 0) {
            logger.warning('启动期旧会话迁移存在内容损失（部分历史可能缺失）', {
              lossy: report.lossy,
              lossySessionIds: report.lossySessionIds,
              backupDir: report.backupDir,
            });
          }
        } catch (error) {
          logger.warning('启动期旧会话单向迁移失败（继续启动）', { error });
        }
      })(),

      // 注册 SessionGateway 内核消息读取提供器（v0.5.0 起无条件内核唯一事实源）
      (async () => {
        try {
          const {
            setSessionGatewayKernelReadProvider,
            setSessionGatewayKernelForkProvider,
            setSessionGatewayKernelProjectionProvider,
          } = await import('@modules/session');
          const {
            getSharedKernelRuntimeProvider,
            createGatewayKernelRead,
            createGatewayKernelFork,
            createGatewayKernelProjection,
          } = await import('../chat/manager/kernelRuntimeProvider.js');
          const kernelReadProvider = getSharedKernelRuntimeProvider();
          setSessionGatewayKernelReadProvider(() =>
            createGatewayKernelRead(kernelReadProvider)
          );
          setSessionGatewayKernelForkProvider(() =>
            createGatewayKernelFork(kernelReadProvider)
          );
          setSessionGatewayKernelProjectionProvider(() =>
            createGatewayKernelProjection(kernelReadProvider)
          );
        } catch (error) {
          logger.warning('SessionGateway 内核读取提供器注册失败（非关键）', {
            error,
          });
        }
      })(),

      // 预加载聊天管理器
      (async () => {
        try {
          await import('../chat/ChatManager.js');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 预加载记忆管理器
      (async () => {
        try {
          await import('@openliri/infra/memory/MemoryManager');
        } catch (error) {
          // 忽略预加载错�?
        }
      })(),

      // 注册记忆查询提供者（MemorySummarizer → MemoryQueryProvider 适配）+ 启动老化清理
      (async () => {
        try {
          const { getMemoryManager, setMemoryEvidenceProvider } =
            await import('@openliri/infra/memory/MemoryManager');
          const { MemorySummarizer } =
            await import('@openliri/infra/memory/services/MemorySummarizer');
          const { setMemoryQueryProvider, getCurrentSessionContext } =
            await import('@openliri/service/services/prompt/MemoryPromptProvider');
          const memoryManager = getMemoryManager();

          // P2-1 Validate（2026-11-25）：注入会话证据提供者 —— infra 不直连会话层，
          // 这里用惰性解析（空闲期才真正调用，届时 ChatManager/网关已就绪）。
          try {
            setMemoryEvidenceProvider(async (sessionId, query) => {
              const { getCoreAPI } =
                await import('@modules/runtime/api/CoreAPIImpl.js');
              const results = await getCoreAPI()
                .getChatManager()
                .getSessionGateway()
                .searchTranscript(sessionId, query);
              return results.flatMap((result) =>
                result.entries.map((entry) => {
                  const candidate = entry as {
                    role?: string;
                    content?: unknown;
                  };
                  return {
                    role: candidate.role,
                    content: candidate.content,
                  };
                })
              );
            });
          } catch (error) {
            logger.warning('注册记忆证据提供者失败（Validate 阶段将跳过）', {
              error,
            });
          }

          // 团队记忆同步（Phase 0，2026-11-25）：默认关；开启且配置 serverUrl 时才启动
          try {
            const {
              defaultTeamMemorySyncService,
              isTeamMemorySyncEnabled,
              resolveTeamMemorySyncConfig,
            } =
              await import('@openliri/infra/memory/services/TeamMemorySyncService');
            if (isTeamMemorySyncEnabled()) {
              defaultTeamMemorySyncService.updateConfig(
                resolveTeamMemorySyncConfig()
              );
              // Phase 2N-0：Bearer 令牌来自本机凭据库（`credentials.json` 的 `teamSync` 条目）；
              // 缺失时不阻断启动，由服务端 401 如实暴露（不伪造成功）。
              try {
                const { getCredentialStore } =
                  await import('@modules/ai/credentials/CredentialStore');
                defaultTeamMemorySyncService.setAuthToken(
                  getCredentialStore().get('teamSync') ?? null
                );
              } catch (error) {
                logger.warning('团队记忆同步令牌读取失败（按未认证请求发送）', {
                  error,
                });
              }
              defaultTeamMemorySyncService.start();
            }
          } catch (error) {
            logger.warning('团队记忆同步初始化失败（已跳过）', { error });
          }

          const summarizer = new MemorySummarizer(memoryManager);
          setMemoryQueryProvider({
            async getMemorySummaries(limit?: number) {
              const ctx = getCurrentSessionContext();
              return summarizer.getSummaries(limit, ctx ?? undefined);
            },
          });

          // 记忆老化自动清理（任务 1）：启动时先清理一次
          try {
            const cleaned = await memoryManager.cleanupExpiredMemories();
            if (cleaned > 0) {
              logger.info(`启动时清理了 ${cleaned} 条过期记忆`);
            }
          } catch (error) {
            logger.warning('启动时清理过期记忆失败', { error });
          }

          // 注册定时清理（每 6 小时），保存引用以便退出时清理。
          // P2-2：`unref()` —— 记忆清理属**可放弃的周期性维护**，而 init 会被 CLI/REPL 路径导入；
          // 不 unref 会让"只跑一次就结束"的 CLI 进程被这个 6h 定时器挂住（lint:unref 存量项）。
          backgroundTimers.push(
            setInterval(
              async () => {
                try {
                  const cleaned = await memoryManager.cleanupExpiredMemories();
                  if (cleaned > 0) {
                    logger.info(`定时清理了 ${cleaned} 条过期记忆`);
                  }
                } catch (error) {
                  logger.warning('定时清理过期记忆失败', { error });
                }
              },
              6 * 60 * 60 * 1000
            ).unref()
          );

          // 检查旧目录残留记忆文件（问题 2）
          try {
            const { mkdir, readdir, copyFile } = await import('fs/promises');
            const { existsSync } = await import('fs');
            const { join } = await import('path');
            const { resolveDataDir } =
              await import('@openliri/infra/environment');
            const legacyDir = join(resolveDataDir(), 'pyapp', 'data', 'memory');
            if (existsSync(legacyDir)) {
              const legacyFiles = await readdir(legacyDir);
              const mdFiles = legacyFiles.filter((f: string) =>
                f.endsWith('.md')
              );
              if (mdFiles.length > 0) {
                logger.warning(`发现 ${mdFiles.length} 个旧目录残留记忆文件`, {
                  legacyDir,
                });
                // 以归档方式复制到新目录，不做格式转换
                const archiveDir = join(resolveDataDir(), 'memory', '.legacy');
                await mkdir(archiveDir, { recursive: true });
                for (const file of mdFiles) {
                  await copyFile(join(legacyDir, file), join(archiveDir, file));
                }
                logger.info(`已将旧目录残留文件归档至 ${archiveDir}`);
              }
            }
          } catch (err) {
            // 旧目录检查失败不阻塞启动
          }
        } catch (error) {
          logger.warning('记忆查询提供者注册失败', { error });
        }
      })(),

      // P3-9: 自动记忆心跳 — 定期触发记忆老化检查与整合
      (async () => {
        try {
          const { AutoMemoryHeartbeat } =
            await import('@openliri/infra/memory/AutoMemoryHeartbeat');
          const { memoryAgeManager, startAutoArchive, stopAutoArchive } =
            await import('@openliri/infra/memory/utils/MemoryAgeManager');
          const { getMemoryManager } =
            await import('@openliri/infra/memory/MemoryManager');
          const autoArchiveMm = getMemoryManager();
          // 自动归档来源与落盘回调：此前未注入 ⇒ findArchiveCandidates 恒返回 []，
          // 定时器空转且无候选。归档走 store.archiveMemory（软归档到 .trash，可恢复）。
          memoryAgeManager.updateConfig({
            autoArchive: {
              getMemories: async () =>
                (await autoArchiveMm.getAllMemories()).map((m) => ({
                  id: m.id,
                  createdAt: m.createdAt.getTime(),
                  updatedAt: m.updatedAt.getTime(),
                  isPinned: m.metadata.isPinned === true,
                  importance: m.metadata.importance,
                })),
              onArchive: async (candidates) => {
                for (const candidate of candidates) {
                  await autoArchiveMm
                    .getStore()
                    .archiveMemory(candidate.memoryId);
                }
              },
            },
          });
          const heartbeat = new AutoMemoryHeartbeat(async (action) => {
            try {
              switch (action.type) {
                case 'memory_age':
                  startAutoArchive();
                  return true;
                case 'dream':
                  // 记忆整合 — 当前为空操作（2026-11-25 `.trae/specs/dream-buddy-wiring.md` P1-1：
                  // 真实梦境由 DreamEngine / UnifiedDreamCycle 驱动，本分支不接线；如无需求后续应移除该 case）
                  return true;
                default:
                  return false;
              }
            } catch {
              return false;
            }
          });
          heartbeat.start();
          registerShutdownHandler(() => {
            heartbeat.stop();
            stopAutoArchive();
          });
        } catch {
          // 心跳初始化失败不阻塞启动
        }
      })(),

      // 注册知识库查询提供者（HybridKnowledgeRouter → KnowledgeSummarizer → KnowledgeQueryProvider 适配）
      (async () => {
        try {
          const { knowledgeDocsProvider, fileDocsProvider } =
            await import('@modules/docs/FileDocsProvider.js');
          const { KnowledgeSummarizer } =
            await import('@openliri/knowledge/KnowledgeSummarizer.js');
          const { setKnowledgeQueryProvider } =
            await import('@openliri/service/services/prompt/KnowledgePromptProvider');
          const { createVectorStore } =
            await import('@openliri/knowledge/semantic/VectorStoreFactory.js');
          const { SemanticIndexUpdater } =
            await import('@openliri/knowledge/SemanticIndexUpdater.js');
          const { globalEmbeddingManager } = await import('@modules/ai');
          const { resolveDataSubDir } =
            await import('@openliri/infra/environment');

          // 创建共享向量存储（当前唯一实现 JsonlVectorStore；B5 已下架 sqlite_vec 分支）
          // B0/B3（2026-09-08）：同一实例同时注入 SemanticIndexUpdater（写入）与
          // knowledgeRouter（读取/enrichContext），替代已 @deprecated 的 SemanticStore
          // 单独注入——补齐 vectorStore 新接口调用链并消除"写/读双实例各持内存副本"
          const indexDir = resolveDataSubDir('semantic-index');
          // 索引身份取 EmbeddingManager 实际解析结果（模型来自 DB 任务分工，禁止硬编码）
          await globalEmbeddingManager.initialize();
          const embeddingIdentity = globalEmbeddingManager.getIdentity();
          const vectorStore = createVectorStore(indexDir, embeddingIdentity);

          // 初始化语义索引增量更新器（监听 knowledge:changed 事件）
          // KB-SEM（2026-08-27）：传入知识库根目录，updater 归一化路径与 builder 一致
          const { getDefaultKnowledgeBaseRegistry } =
            await import('@openliri/knowledge/KnowledgeBaseRegistry.js');
          const semanticIndexUpdater = new SemanticIndexUpdater(
            globalEmbeddingManager,
            {
              indexDir,
              store: vectorStore,
              knowledgeRoot:
                getDefaultKnowledgeBaseRegistry().getKnowledgeRoot(),
            },
            globalEventBus
          );
          await semanticIndexUpdater.initialize();

          // 创建 KnowledgeRouter 并注入 vectorStore（新接口）
          // 使用共享单例 knowledgeRouter，确保 KnowledgeDeleteTool 等模块可共享索引
          const { knowledgeRouter } =
            await import('@openliri/knowledge/KnowledgeRouter.js');
          const { KnowledgeConfig } =
            await import('@openliri/knowledge/KnowledgeConfig.js');
          knowledgeRouter.configure({
            providers: [fileDocsProvider, knowledgeDocsProvider],
            vectorStore,
            knowledgeConfig: await KnowledgeConfig.load(),
          });

          // 注入 KnowledgeGraph 用于 GraphRAG 增强
          try {
            // 多租户 P1（2026-10-21）：注入**身份感知代理** —— 每次调用按当前请求身份取
            // 图谱实例（本地身份 ⇒ 共享 app.db，零变更；已认证 ⇒ `<scoped>/app.db`）。
            // 原先在此显式传 `resolveDbPath()` 会把路由器的图谱永久钉在共享库上。
            const { ScopedKnowledgeGraph } =
              await import('@openliri/knowledge/graph/ScopedKnowledgeGraph.js');
            const graph = new ScopedKnowledgeGraph();
            await graph.init();
            knowledgeRouter.configure({
              knowledgeGraph:
                graph as unknown as import('@openliri/knowledge/graph/KnowledgeGraph.js').KnowledgeGraph,
            });
            logger.info('KnowledgeGraph 已注入 KnowledgeRouter');
          } catch (graphErr) {
            // GraphRAG 初始化失败不阻塞搜索
            logger.warning('KnowledgeGraph 注入失败，GraphRAG 暂不可用', {
              error: String(graphErr),
            });
          }

          // 注入 EventBus 实现增量索引更新（先退订防止热重载重复订阅）
          for (const sub of _knowledgeSubscriptions) sub.unsubscribe();
          _knowledgeSubscriptions.length = 0;
          // B9（2026-09-08）：created/updated 用 800ms 去抖合并——编译/保存常连续
          // 触发多个变更事件，此前每个事件都全量 buildIndex 一次（多文档批次=多次全量扫）
          let indexDebounce: ReturnType<typeof setTimeout> | null = null;
          _knowledgeSubscriptions.push(
            globalEventBus.subscribe('knowledge:changed', (event: unknown) => {
              const evt = event as { action: string; filePath: string };
              if (evt.action === 'deleted') {
                knowledgeRouter.removeFromIndex(evt.filePath);
              } else if (evt.action === 'created' || evt.action === 'updated') {
                // 新增/更新：去抖后单次全量重建倒排索引（保守方案确保一致性）。
                // 编译入库（KnowledgeCompiler）发布 updated 事件后，新文档可被搜索立即命中。
                if (indexDebounce) clearTimeout(indexDebounce);
                indexDebounce = setTimeout(() => {
                  indexDebounce = null;
                  void knowledgeRouter.buildIndex().catch((err) =>
                    logger.warning('知识变更后倒排索引重建失败', {
                      error: String(err),
                    })
                  );
                }, 800);
              }
            })
          );
          // 初始建索引：优先 stat 清单缓存（D4：避免每次启动读全量正文比对）
          await knowledgeRouter.ensureIndex();
          const summarizer = new KnowledgeSummarizer(knowledgeRouter);
          setKnowledgeQueryProvider(summarizer);

          logger.info('语义索引更新器已启动', { indexDir });
        } catch (error) {
          logger.warning('知识库查询提供者注册失败', { error });
        }
      })(),

      // 初始化知识图谱孤儿边自动清理
      (async () => {
        try {
          // 延迟获取 KnowledgeRouter 中的 KnowledgeGraph（异步初始化可能尚未完成）
          const { knowledgeRouter: kr } =
            await import('@openliri/knowledge/KnowledgeRouter.js');
          const graph = kr.getKnowledgeGraph();

          if (!graph) {
            logger.info('KnowledgeGraph 未可用，跳过孤儿边清理注册');
            return;
          }

          // 监听删除事件，自动清理悬挂边（先退订防止热重载重复订阅）
          _knowledgeSubscriptions.push(
            globalEventBus.subscribe('knowledge:changed', (event: unknown) => {
              const evt = event as { action: string };
              if (evt.action === 'deleted') {
                // 延迟异步清理，不阻塞删除主流程
                setTimeout(async () => {
                  try {
                    // 获取所有当前有效的实体 ID（基于知识库文档标题）
                    const { knowledgeDocsProvider } =
                      await import('@modules/docs/FileDocsProvider.js');
                    const docs = await knowledgeDocsProvider.buildIndex();
                    const validIds = new Set(
                      docs.map((d) =>
                        d.title.toLowerCase().replace(/\s+/g, '_')
                      )
                    );
                    const cleaned = await graph.cleanupOrphans(validIds);
                    if (cleaned > 0) {
                      logger.info('已清理知识图谱孤儿边', { cleaned });
                    }
                  } catch (cleanErr) {
                    // 清理失败不报错，下次操作时再清理
                  }
                }, 5000);
              }
            })
          );

          logger.info('知识图谱孤儿边清理监听已注册');
        } catch (error) {
          logger.warning('知识图谱初始化失败', { error: String(error) });
        }
      })(),

      // 初始化用户知识库目录 + 旧路径数据迁移
      (async () => {
        try {
          const { mkdir } = await import('fs/promises');
          const { existsSync } = await import('fs');
          const { join } = await import('path');

          const userKnowledgeDir = join(resolvePyappHome(), 'knowledge');
          if (!existsSync(userKnowledgeDir)) {
            await mkdir(userKnowledgeDir, { recursive: true });
            logger.info('用户知识库目录已创建', { path: userKnowledgeDir });
          }

          const { migrateKnowledgeBase } =
            await import('@openliri/knowledge/KnowledgeMigration.js');
          const result = await migrateKnowledgeBase();
          if (result.migrated > 0) {
            logger.info(
              `旧知识库文档已迁移: ${result.migrated} 个迁移, ${result.skipped} 个跳过`
            );
          }
        } catch (error) {
          logger.warning('用户知识库目录初始化失败', { error });
        }
      })(),

      // 预加载文档系统
      (async () => {
        try {
          await import('@modules/docs/HelpSystem.js');
        } catch (error) {
          // 忽略预加载错误
        }
      })(),

      // 启动时静默检查更新（非阻塞）
      (async () => {
        try {
          const { autoUpdater } = await import('../cli/autoUpdater.js');
          await autoUpdater.checkAndNotify();
        } catch (err) {
          // 更新检查失败不影响启动
        }
      })(),

      // 初始化内置技能（BundledSkillLoader → SkillRegistry 注册）
      // 2026-09-30（D-126，`R00-003` P6-b/G6-a）：实现自 `constants/systemPromptSections` **迁入 `skills/`**
      (async () => {
        try {
          const { initBuiltinSkills } =
            await import('@modules/skills/BuiltinSkillBootstrap.js');
          await initBuiltinSkills();
          logger.info('内置技能初始化完成');
        } catch (error) {
          logger.warning('内置技能初始化失败（非关键）', { error });
        }
      })(),

      // 初始化技能生命周期（辅助组件 DB 持久化 + 事件订阅）
      (async () => {
        try {
          const { skillRegistry } = await import('@modules/skills');
          const { registerPromptSections } = await import('@modules/context');
          registerPromptSections();
          const { getSkillDB, initializeSkillLifecycle } =
            await import('@modules/skills/persistence/index.js');
          const skillDB = getSkillDB();
          // T3.7：返回清理函数，应用关闭时回收技能辅助组件的 Registry 事件监听
          const disposeSkillLifecycle = await initializeSkillLifecycle(
            skillRegistry,
            skillDB
          );
          registerShutdownHandler(() => disposeSkillLifecycle());
          logger.info('技能生命周期初始化完成');
        } catch (error) {
          logger.warning('技能生命周期初始化失败（非关键）', { error });
        }
      })(),

      // 注册第三方适配器（ClawHubAdapter → ThirdPartyAdapterRegistry）
      (async () => {
        try {
          const { ClawHubAdapter } =
            await import('@modules/skills/loaders/adapter/clawhub/ClawHubAdapter.js');
          const { thirdPartyAdapterRegistry, getSkillHub, skillRegistry } =
            await import('@modules/skills');
          const { registerPromptSections } = await import('@modules/context');
          registerPromptSections();
          const adapter = ClawHubAdapter.getInstance();
          await adapter.initialize();
          // 注入 SkillRegistry 引用，使安装/卸载操作同步通知 Registry
          adapter.setSkillRegistry(skillRegistry);
          thirdPartyAdapterRegistry.register(adapter);
          // 2026-08-06：启动时将已安装的第三方技能（vendor 索引中 enabled 的）注册进 registry，
          // 否则重启后已安装技能从 SkillTool/注入链路消失（仅安装时实时注册，启动不加载）
          try {
            const installed = await adapter.loadSkills();
            for (const skill of installed) {
              skillRegistry.register(skill);
            }
            if (installed.length > 0) {
              logger.info(
                `已加载 ${installed.length} 个已安装的第三方技能到 SkillRegistry`
              );
            }
          } catch (loadErr) {
            logger.warning('加载已安装第三方技能失败（非关键）', {
              error: String(loadErr),
            });
          }
          logger.info('ClawHubAdapter 已注册到 ThirdPartyAdapterRegistry');
        } catch (error) {
          logger.warning('ClawHubAdapter 注册失败（非关键）', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })(),
      // DSH 兼容桥接（默认内建懒启动：未设置时仅注册懒启动器；LIRI_DSH_COMPAT_ENABLED=true 启动即装配；false 关闭）
      (async () => {
        try {
          const { startDshCompatBridge } =
            await import('./dshCompatStartup.js');
          await startDshCompatBridge();
        } catch (error) {
          logger.warning('DSH 兼容桥接启动失败（非关键）', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })(),
    ];

    // 并行执行所有预加载任务
    await Promise.allSettled(prefetchTasks);
  } catch (error) {
    // 忽略预加载错�?
    logger.warning('延迟预加载失败', { error });
  }
}
