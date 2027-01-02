/**
 * BootPipelineIntegrator — 启动管道集成器
 *
 * 将现有启动代码（main.ts launch()、entrypoints/init.ts、AppCore.initialize()）
 * 迁移到 BootPipeline 的 8 阶段架构。
 *
 * 职责:
 * 1. 注册各阶段的标准处理器（从现有代码迁移而来）
 * 2. 提供单步执行入口，替代 launch() 中直接调用 DIContainer.bootstrap()
 * 3. 保持与现有代码的向后兼容
 */

import { feature as buildFeature } from 'bun:bundle';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { BootPhase } from './BootPhase';
import { bootPipeline } from './BootPipeline';
import type { BootContext } from './BootPipeline';
import type { RouterTier } from '@modules/types/router';
import { handleError } from '@openliri/infra/error/handleError';
// 2026-11-24（R00-003 收口）：CoreAPI 注入包的惰性门面（入口层装配；契约测试同源复用）
import {
  createA2APortFacade,
  createAutoReplyOpsFacade,
  createBridgePortFacade,
  createBuddyOpsFacade,
  createChatRequestOpsFacade,
  createChatStreamRuntimeFacade,
  createCommandsOpsFacade,
  createDreamOpsFacade,
  createFastModeStateFacade,
  createGitContextSnapshotFacade,
  createKernelObservationOpsFacade,
  createKnowledgeDocsFacade,
  createModuleEnablementSnapshotFacade,
  createWorkbenchExtensionAdminFacade,
  createPathGuardOpsFacade,
  createPluginAdminPortFacade,
  createProjectOpsFacade,
  createQueryOpsFacade,
  createResourceGovernorSnapshotFacade,
  createAgentTaskOpsFacade,
  createAiOpsFacade,
  createLlmChatAiFacade,
  createSandboxOpsFacade,
  createSemanticStoreOpsFacade,
  createSkillsHelperOpsFacade,
  createSkillsOpsFacade,
  createTaskOpsFacade,
  createTenantPurgeFacade,
  createToolMetricsOpsFacade,
  createToolsPortFacade,
  createToolVisibilityOpsFacade,
  createVfsMountRegistryFacade,
  createWorkspaceOpsFacade,
  createWorkspaceSessionInfoOpsFacade,
  createWorkspaceStorageOpsFacade,
} from '../../entrypoints/coreApiAppDepsFacades';

const logger = getLogger('BootPipelineIntegrator');

/**
 * D-227（2026-10-02，B12 `runtime -> app` 收口）：组合根为 `CoreAPIImpl` 注入 app 层能力包。
 *
 * `CoreAPIImpl`（service 层）原**静态**值导入 `@modules/{tools,chat,ai,compaction}`（4 条
 * `runtime -> app` 倒挂）⇒ 改为经 `setCoreApiAppDeps()` 由**入口层**装配注入。
 *
 * ⚠️ 只需「注册早于任何 app 依赖**访问**」——`CoreAPIImpl` 对注入包**懒解析**（getter），
 * 故「创建」(`getCoreAPI()`)与「注册」顺序无关。
 *
 * 本函数由多入口复用：① 真实启动 `entrypoints/init.ts`（在预创建 CoreAPI 单例之前）；
 * ② 本文件的 Phase 5（BootPipeline 路径，`main.ts` 尚未接线到管道，见文件头说明）。
 *
 * D-230（2026-10-02）**幂等守卫（必须）**：本函数被**多入口**调用
 * （`entrypoints/init.ts` · 本文件 Phase 5 · `entrypoints/repl.ts#initializeChatManager`）。
 * 若每次都被重新装配，则会**重建 app 实例并整体覆盖注入包** —— 已建立的运行时状态会
 * 随旧实例被丢弃。**实测回归**（2026-10-02 12:52）：`warmupLLM()` 已把 LLM 客户端挂到
 * ChatManager#1（日志 `LLM 客户端已通过 CoreAPIImpl 延迟初始化`），随后第二次注册把
 * 注入包换成 ChatManager#2（日志 `yield 恢复器已装配 listeners:2`）⇒ 消息流在 #2 上
 * `getLLMClient()` 为空 ⇒ 抛 `LLM client not initialized`（`streamMessageFlow.ts:961`）。
 * ⇒ **组合根只装配一次**，后续调用为 no-op（保留首个实例，与 `CoreAPIImpl` 的懒解析一致）。
 */
let _appDepsRegistered = false;

export async function registerCoreApiAppDeps(): Promise<void> {
  if (_appDepsRegistered) return;
  const { setCoreApiAppDeps } =
    await import('@modules/runtime/api/CoreAPIImpl');
  const { createChatManager, getCheckpointService } =
    await import('@modules/chat');
  const { globalToolManager, getConverterEngine, FileTypeDetector } =
    await import('@modules/tools');
  const { modelRouter, resolveModelRoute, RouteKey, globalEmbeddingManager } =
    await import('@modules/ai');
  const { AutoCompactService } = await import('@modules/compaction');
  const {
    setResourceGovernorPreemptHandler,
    setResourceGovernorObserver,
    emitResourceGovernorEvent,
  } = await import('@modules/resourceGovernor');
  // T1/T6：办公路由门面按需动态加载；DROP_OFFICE 构建不打包该门面/办公 handlers。
  const officeRouteFacades = buildFeature('DROP_OFFICE')
    ? null
    : await import('../../entrypoints/officeRouteFacades');

  const chatManager = createChatManager();

  setCoreApiAppDeps({
    chatManager,
    // ⚠️ 必须是 `globalToolManager`（CC 兼容**包装层**，即原 `CoreAPIImpl` 的默认值）——
    // 它同时暴露 `getTools/getTool/executeTool`（包装层）与 `getInner()`（→ 增强层
    // `loadBuiltinTools`/`getRegistry`）。若注入 `getToolManager()`（**增强层**本体）会缺失
    // `getTools`/`getInner`（实测：`this.toolManager.getInner is not a function`）。
    toolManager: globalToolManager,
    converterEngine: getConverterEngine(),
    fileTypeDetector: new FileTypeDetector(),
    router: {
      resolveDefault: () => modelRouter.resolve('default') ?? '',
      resolveWithPhase: (phase) =>
        modelRouter.resolveWithPhase(RouteKey.CHAT, phase as never) ?? null,
      resolveChat: () => resolveModelRoute(RouteKey.CHAT),
    },
    getCheckpointService,
    createAutoCompactService: () => new AutoCompactService(),
    globalEmbeddingManager,
    // 2026-11-24（R00-003 收口）：service 侧只经注入端口/门面取值；实现集中在
    // `entrypoints/coreApiAppDepsFacades.ts`（同源供 handler 契约测试复用，避免两份门面逻辑）。
    commandsOps: createCommandsOpsFacade(),
    knowledgeDocsProvider: createKnowledgeDocsFacade(),
    dreamOps: createDreamOpsFacade(),
    autoReplyOps: createAutoReplyOpsFacade(),
    buddyOps: createBuddyOpsFacade(),
    vfsMountRegistry: createVfsMountRegistryFacade(),
    resourceGovernorSnapshot: createResourceGovernorSnapshotFacade(),
    moduleEnablementSnapshot: createModuleEnablementSnapshotFacade(),
    workbenchExtensionAdmin: createWorkbenchExtensionAdminFacade(),
    workbenchExtensions: async () => {
      const { workbenchExtensionHost } =
        await import('../../extension/WorkbenchExtensionHost');
      return workbenchExtensionHost.list().map((record) => ({
        id: record.manifest.id,
        name: record.manifest.name,
        version: record.manifest.version,
        moduleId: record.manifest.moduleId,
        state: record.state,
        enabled: record.state === 'enabled' || record.state === 'loaded',
        capabilities: [...(record.manifest.capabilities ?? [])],
        permissions: [...(record.manifest.permissions ?? [])],
        workbench: {
          group: record.manifest.workbench.group,
          nav: record.manifest.workbench.nav,
          ui: record.manifest.workbench.ui,
        },
        source: 'local',
      }));
    },
    sandboxOps: createSandboxOpsFacade(),
    gitContextSnapshot: createGitContextSnapshotFacade(),
    pathGuardOps: createPathGuardOpsFacade(),
    toolMetricsOps: createToolMetricsOpsFacade(),
    projectOps: createProjectOpsFacade(),
    pluginAdminPort: createPluginAdminPortFacade(),
    chatRequestOps: createChatRequestOpsFacade(),
    a2aPort: createA2APortFacade(),
    fastModeState: createFastModeStateFacade(),
    workspaceOps: createWorkspaceOpsFacade(),
    workspaceStorageOps: createWorkspaceStorageOpsFacade(),
    bridgePort: createBridgePortFacade(),
    workspaceSessionInfoOps: createWorkspaceSessionInfoOpsFacade(),
    kernelObservationOps: createKernelObservationOpsFacade(),
    chatStreamRuntime: createChatStreamRuntimeFacade(),
    toolsOps: createToolsPortFacade(),
    toolVisibilityOps: createToolVisibilityOpsFacade(),
    officeRoutes: officeRouteFacades
      ? officeRouteFacades.createOfficeRouteFacade()
      : async () => ({ dispatch: async () => false }),
    tenantPurge: createTenantPurgeFacade(),
    queryOps: createQueryOpsFacade(),
    skillsOps: createSkillsOpsFacade(),
    skillsHelpers: createSkillsHelperOpsFacade(),
    taskOps: createTaskOpsFacade(),
    agentTaskOps: createAgentTaskOpsFacade(),
    aiOps: createAiOpsFacade(),
    semanticStoreOps: createSemanticStoreOpsFacade(),
    llmChatAi: createLlmChatAiFacade(),
  });

  // P26-1 §9.2（D6=B，2026-10-07）：跨会话抢占 = **中止并丢弃**被抢占会话的流。
  // 治理器不硬依赖 chat 层 ⇒ 由**入口层组合根**注入回调（同上方 `setCoreApiAppDeps` 先例）。
  setResourceGovernorPreemptHandler((victimSessionId) => {
    chatManager.abortSessionStream(victimSessionId);
  });

  // PC-2（前端相位，2026-10-07）：抢占/排队/放行事件经**全局 SSE** 下发，
  // 前端 `useNotificationSSE` 订阅 `system:resource_governor` ⇒ 区分"被抢占"与"用户中止"。
  // 治理器零传输依赖 ⇒ 观察者同样由组合根注入（`liveEvents.ts`）。
  setResourceGovernorObserver(emitResourceGovernorEvent);

  _appDepsRegistered = true;
}

/**
 * 注册标准启动处理器
 *
 * 将当前 launch() 中的初始化逻辑按阶段注册到 BootPipeline。
 * 各阶段职责与现有代码的映射关系：
 *
 *   Phase 1 ENV_DETECT    ← main.ts 环境检测部分（setupWindowsSecurity, 信号处理）
 *   Phase 2 CONFIG_LOAD   ← entrypoints/init.ts 配置加载部分（startup.yaml, enableConfigs）
 *   Phase 3 CORE_INFRA    ← 核心基础设施就绪确认（Logger/Error/EventBus 已在 import 时初始化）
 *   Phase 4 DI_STARTUP    ← launch() V2 路径: DIContainer.bootstrap()
 *   Phase 5 DOMAIN_INIT   ← launch() T1.25-T1.8: ModelRegistry, SmartRouter, ACP 桥接
 *   Phase 6 INFRA_STARTUP ← entrypoints/init.ts 并行初始化部分（tools, commands, monitoring, gateway）
 *   Phase 7 INTERFACE_START ← launch() T2 模式分发
 *   Phase 8 BOOT_COMPLETE  ← 启动完成报告
 */
export function registerStandardHandlers(): void {
  // ============================================================
  // Phase 1: 环境检测
  // 说明：setupWindowsSecurity()、checkSingletonInstance()、uncaughtException 信号处理
  //   必须在所有模块加载之前注册，因此由 main.ts launch() 直接执行，不在管道中重复。
  //   此处理器仅做就绪确认和日志记录。
  // ============================================================
  bootPipeline.register({
    id: 'env:detect',
    phase: BootPhase.ENV_DETECT,
    handler: async (ctx: BootContext) => {
      logger.info(`[Phase 1] 环境检测 — 模式: ${ctx.mode}`);

      // 验证 LIRI_HOME 已设置（由 main.ts 在调用管道前设置）
      if (!process.env.LIRI_HOME) {
        logger.warn('[Phase 1] LIRI_HOME 未设置，启动路径可能不完整');
      }

      // 验证 Windows 安全适配已执行（由 main.ts 在调用管道前执行）
      if (process.platform === 'win32') {
        logger.debug('[Phase 1] Windows 安全适配就绪');
      }

      logger.info('[Phase 1] 环境检测完成');
    },
    priority: 0,
    description: '运行时环境检测与系统兼容性检查',
  });

  // ============================================================
  // Phase 2: 配置加载
  // 迁移自: entrypoints/init.ts init()
  //   0. 加载 startup.yaml
  //   1. 加载用户数据目录配置
  //   2. 启用配置系统 enableConfigs()
  //   3. 确保数据目录结构完整
  //   4. 设置优雅关闭
  // ============================================================
  bootPipeline.register({
    id: 'config:load',
    phase: BootPhase.CONFIG_LOAD,
    handler: async (_ctx: BootContext) => {
      logger.info('[Phase 2] 配置加载');

      // 0. 加载 startup.yaml（在 enableConfigs 之前，以影响配置加载行为）
      const {
        loadStartupConfig,
        formatConfigSummary,
        extractModuleEnablementConfig,
      } = await import('@modules/bootstrap/StartupYamlLoader.js');
      const startupResult = loadStartupConfig();
      if (startupResult.found) {
        logger.info(
          `startup.yaml 配置摘要: ${formatConfigSummary(startupResult.config)}`
        );
      }
      // 将 startup 配置写入上下文供后续阶段使用
      _ctx.data.set('startupConfig', startupResult.config);
      // PR-1（A1）：此处校验并提取 modules 启停配置，Phase 4 注入 ModuleRegistry（非法即 fail-fast）
      _ctx.data.set(
        'moduleEnablementConfig',
        extractModuleEnablementConfig(startupResult)
      );

      // 1. 加载用户数据目录配置
      try {
        const { loadUserSettings } =
          await import('@openliri/infra/config/settings/userSettings');
        const { setUserDataDirOverride } =
          await import('@openliri/infra/environment');
        const settings = loadUserSettings();
        const dataDirectory = settings.dataDirectory as string | undefined;
        if (
          dataDirectory &&
          typeof dataDirectory === 'string' &&
          dataDirectory.trim()
        ) {
          setUserDataDirOverride(dataDirectory.trim());
          logger.info(`用户数据目录已从设置加载: ${dataDirectory}`);
        }
      } catch {
        logger.debug('加载用户数据目录配置失败（使用默认值）');
      }
      // P2-12（2026-12-05）：override 应用后复跑路径一致性检查
      try {
        const { validatePathConsistency } =
          await import('@openliri/infra/environment');
        validatePathConsistency({ warn: (msg) => logger.warning(msg) });
        // P3（2026-12-05）：迁移登记的旧目录清理（override 已生效）
        const { runPendingDataDirCleanup } =
          await import('@openliri/infra/environment/pendingCleanup');
        const cleanup = runPendingDataDirCleanup();
        if (cleanup && cleanup.errors.length > 0) {
          logger.warning('旧数据目录清理未完成（下次启动重试）', {
            oldDir: cleanup.oldDir,
            errors: cleanup.errors.slice(0, 5),
          });
        }
      } catch (error) {
        // @ignore-catch — 路径校验失败不阻断启动
        logger.debug('路径一致性校验失败（忽略）', { error });
      }

      // 2. 启用配置系统
      const { enableConfigs } = await import('@openliri/infra/config');
      enableConfigs();

      // 3. 确保所有数据目录结构完整
      const { ensureDataDirectories } =
        await import('@openliri/infra/environment');
      ensureDataDirectories();

      // 4. 设置优雅关闭
      const { setupGracefulShutdown } =
        await import('@openliri/infra/utils/gracefulShutdown');
      setupGracefulShutdown();

      logger.info('[Phase 2] 配置加载完成');
    },
    priority: 0,
    description: '配置加载与 ConfigManager 初始化',
  });

  // ============================================================
  // Phase 3: 核心基础设施初始化
  // 说明：Logger/Error/EventBus/State 已在模块 import 时完成初始化。
  //   此阶段确认这些基础设施已就绪，可被下游使用。
  // ============================================================
  bootPipeline.register({
    id: 'core:infra',
    phase: BootPhase.CORE_INFRA,
    handler: async (_ctx: BootContext) => {
      logger.info('[Phase 3] 核心基础设施 — 就绪确认');

      // Logger 已在模块级初始化，确认可用
      logger.debug('[Phase 3] Logger 就绪');

      // 确认 Error 系统可用（ErrorService 模块尚未实现，跳过）
      logger.debug('[Phase 3] Error 服务检查跳过（模块未实现）');

      // 注册启动配置到日志系统（如果配置已加载）
      try {
        const { configManager } = await import('@openliri/infra/config');
        if (configManager) {
          logger.debug('[Phase 3] ConfigManager 就绪');
        }
      } catch {
        // @ignore-catch — config 模块/管理器尚未就绪时跳过探测
      }

      logger.info('[Phase 3] 核心基础设施确认完成');
    },
    priority: 0,
    description: 'Logger, Error, State, EventBus 就绪确认',
  });

  // ============================================================
  // Phase 4: DIContainer 启动
  // 迁移自: launch() V2 路径: DIContainer.bootstrap()
  // ============================================================
  bootPipeline.register({
    id: 'di:startup',
    phase: BootPhase.DI_STARTUP,
    handler: async (ctx: BootContext) => {
      logger.info('[Phase 4] DIContainer 启动');
      const { getDIContainer } = await import('@openliri/kernel');
      const { moduleRegistry } = await import('../../modules/ModuleRegistry');
      // PR-1（A1）：注入 Phase 2 提取的 modules 启停配置（缺省 undefined ⇒ 全启用）
      moduleRegistry.configureModuleEnablement(
        ctx.data.get('moduleEnablementConfig') as
          | { enabled?: string[]; disabled?: string[] }
          | undefined
      );
      await getDIContainer().bootstrap(moduleRegistry, {
        mode: ctx.mode,
        args: ctx.args,
        debug: ctx.debug,
        verbose: ctx.verbose,
        skipEnvInit: ctx.skipEnvInit,
      });
    },
    priority: 0,
    description: 'DIContainer 启动 — 服务注册 → 依赖解析 → 自动装配',
  });

  // ============================================================
  // Phase 5: 领域模块初始化
  // 迁移自: launch() T1.25-T1.8
  //   - ModelRegistry 加载默认模型 + 用户配置
  //   - ModelPricingService 初始化
  //   - ACP 模块桥接
  //   - SmartRouter 初始化
  // ============================================================
  bootPipeline.register({
    id: 'domain:init',
    phase: BootPhase.DOMAIN_INIT,
    handler: async (_ctx: BootContext) => {
      logger.info('[Phase 5] 领域模块初始化');

      // T1.2: 从环境变量读取信任的工作区（仅合并 trustedWorkspaces 字段）
      try {
        const { configManager, injectTrustedWorkspaceFromEnv } =
          await import('@openliri/infra/config');
        injectTrustedWorkspaceFromEnv(configManager);
      } catch {
        // @ignore-catch — 注入环境变量信任工作区失败时跳过（非致命）
      }

      // T1.25: 加载模型配置
      try {
        const { ModelRegistry } = await import('@modules/ai');
        const registry = ModelRegistry.getInstance();

        // 初始化 DB
        const { modelPricingService } = await import('@modules/ai').catch(
          () => ({
            modelPricingService: null as unknown as {
              initialize: () => Promise<void>;
            },
          })
        );
        if (modelPricingService) {
          await modelPricingService.initialize();
          const hasDbData = await registry.loadModelsFromDb();
          if (!hasDbData) {
            registry.loadDefaultModels();
            registry.loadUserConfigs();
          }
        } else {
          registry.loadDefaultModels();
          registry.loadUserConfigs();
        }
        await registry.loadDbPricing();
        logger.info('[Phase 5] ModelRegistry 加载完成');
      } catch (e) {
        void handleError(e, {
          module: 'boot:phase5',
          action: 'loadModelPricing',
        });
      }

      // T1.75: 初始化 ACP 模块桥接（非阻塞）
      try {
        const { setupModuleBridgeOnStartup } =
          await import('@modules/bootstrap/moduleBridge/ModuleBridgeSetup');
        await setupModuleBridgeOnStartup();
        logger.info('[Phase 5] ACP 模块桥接初始化完成');
      } catch (e) {
        void handleError(e, {
          module: 'boot:phase5',
          action: 'setupModuleBridge',
        });
      }

      // P1-19 ② / P0-2 续（2026-10-08；2026-11-29 收口）：把"用户工作流模板"接入 seam ——
      // Provider（仅**显式带 tool** 的模板成为可执行定义；内建 4 模板不含 tool ⇒ 不产出）
      // + 模型可见工具 `workflow:run-template`（list / run；不用 enum —— 模板是运行期 CRUD）。
      // ③ 权限策略**不在工具内**：执行转给 seam ⇒ 由 Provider 预检（唯一收口）。
      // 两段各有独立 try/catch（幂等）⇒ 任一失败不阻断另一段。
      // ⚠️ 生产接线在 `entrypoints/init.ts`（本管道未被 main.ts 接线）；此处保留供 benchmark 路径。
      try {
        const { registerWorkflowTemplateDomain } =
          await import('@modules/workspace/workflowTemplateTool');
        const wired = await registerWorkflowTemplateDomain();
        logger.info('[Phase 5] 工作流模板域已接入', wired);
      } catch (e) {
        void handleError(e, {
          module: 'boot:phase5',
          action: 'registerWorkflowTemplateDomain',
        });
      }

      // T1.8: 初始化 SmartRouter 智能路由
      try {
        const { SmartRouter } = await import('@modules/ai');
        const { providerRegistry } = await import('@modules/ai');
        const { configManager } = await import('@openliri/infra/config');

        const routerCfg =
          (configManager.getConfigValue<Record<string, unknown>>(
            'models.router'
          ) as Record<string, unknown>) || {};
        const routerConfig = {
          enabled: routerCfg?.enabled !== false,
          defaultTier: ((routerCfg?.defaultTier as RouterTier) ||
            'medium') as RouterTier,
          sessionSticky: routerCfg?.sessionSticky !== false,
          // @deprecated — 此初始化路径仅被 benchmark-startup.ts 使用。
          // main.ts 已自行初始化 SmartRouter。若未来迁移启动逻辑到此，
          // 需从 DB model_registry 动态填充 tiers，禁止硬编码供应商名。
          tiers: {
            simple: { model: '', providerHint: '' },
            medium: { model: '', providerHint: '' },
            complex: { model: '', providerHint: '' },
            reasoning: { model: '', providerHint: '' },
          },
        };

        // ⚠️ 本路径**有意不注入** `sessionStore`（会话黏性）：它是 benchmark 启动路径
        // （见上方 @deprecated 说明），黏性会让**同会话后续轮复用首轮档位** ⇒ 破坏基准
        // 逐轮判定的确定性。生产接线在 `main.ts`（U7/§21.4，2026-10-06）。
        const smartRouter = new SmartRouter({
          config: routerConfig,
          providerRegistry,
        });

        // D-227（2026-10-02）：组合根注入 CoreAPIImpl 的 app 层能力包 —— 须早于任何 app 依赖**访问**。
        await registerCoreApiAppDeps();

        const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
        getCoreAPI().setSmartRouter(smartRouter);
        logger.info('[Phase 5] SmartRouter 已初始化并注入 CoreAPIImpl');
      } catch (e) {
        void handleError(e, {
          module: 'boot:phase5',
          action: 'initSmartRouter',
        });
      }

      // P38-b（2026-11-10）：reply effects 端口注入与派发扫描器改走**唯一实现**
      // `entrypoints/replyEffectWiring`（生产启动经 `channelRuntime` 调用；本组合根仅 benchmark 使用，
      // 若各自内联一份，生产与脚本会双轨）。模块内幂等，重复调用安全。
      await (
        await import('../../entrypoints/replyEffectWiring')
      ).wireReplyEffectRuntime();

      logger.info('[Phase 5] 领域模块初始化完成');
    },
    priority: 0,
    description: 'Agent, Chat, Session, Memory 等业务模块',
  });

  // ============================================================
  // Phase 6: 基础设施启动
  // 迁移自: entrypoints/init.ts 并行初始化部分
  //   - 工具系统 (createToolManager)
  //   - 命令系统 (initializeCommands)
  //   - 监控服务 (getMonitoringService().start())
  //   - 模型管理 (initializeModelManagementServices)
  //   - Gateway + CoreAPI
  // ============================================================
  bootPipeline.register({
    id: 'infra:startup',
    phase: BootPhase.INFRA_STARTUP,
    handler: async (_ctx: BootContext) => {
      logger.info('[Phase 6] 基础设施启动');

      const results = await Promise.allSettled([
        // 6a: 初始化工具系统
        (async () => {
          try {
            const { createToolManager } =
              await import('../../tools/ToolManager.js');
            createToolManager();
            logger.info('[Phase 6] 工具系统初始化完成');
          } catch (e) {
            void handleError(e, {
              module: 'boot:phase6',
              action: 'initToolSystem',
            });
          }
        })(),

        // 6b: 初始化命令系统
        (async () => {
          try {
            const { initializeCommands } = await import('@modules/commands');
            await initializeCommands();
            logger.info('[Phase 6] 命令系统初始化完成');
          } catch (e) {
            void handleError(e, {
              module: 'boot:phase6',
              action: 'initCommands',
            });
          }
        })(),

        // 6c: 初始化监控服务
        (async () => {
          try {
            const { getMonitoringService } =
              await import('@openliri/infra/monitoring/index');
            const monitoringService = getMonitoringService();
            monitoringService.start();
            logger.info('[Phase 6] 监控服务已启动');
          } catch (e) {
            void handleError(e, {
              module: 'boot:phase6',
              action: 'startMonitoring',
            });
          }
        })(),

        // 6d: 初始化模型管理服务
        (async () => {
          try {
            const { initializeModelManagementServices } =
              await import('../../ai/ModelManagementBootstrap.js');
            await initializeModelManagementServices();
            logger.info('[Phase 6] 模型管理服务初始化完成');
          } catch (e) {
            void handleError(e, {
              module: 'boot:phase6',
              action: 'initModelManagement',
            });
          }
        })(),

        // 6e: 初始化 CoreAPI + Gateway
        (async () => {
          try {
            const { getCoreAPI } =
              await import('../../runtime/api/CoreAPIImpl.js');
            getCoreAPI();

            const { configManager } = await import('@openliri/infra/config');
            const globalConfig = configManager.getGlobalConfig();
            const channelsConfig = globalConfig.channels;

            if (channelsConfig?.gateway?.enabled) {
              try {
                const { cliConfigManager } =
                  await import('../../cli/config.js');
                const gatewayConfig = cliConfigManager.getGatewayConfig();
                gatewayConfig.telegram.enabled =
                  channelsConfig.telegram?.enabled ?? false;
                gatewayConfig.websocket.enabled =
                  (channelsConfig.qq?.enabled ?? false) ||
                  (channelsConfig.discord?.enabled ?? false);
              } catch {
                // @ignore-catch — 旧 CLI Gateway 通道开关同步失败时忽略
              }
            } else {
              try {
                const { cliConfigManager } =
                  await import('../../cli/config.js');
                const gatewayConfig = cliConfigManager.getGatewayConfig();
                gatewayConfig.enabled = false;
                gatewayConfig.websocket.enabled = false;
              } catch {
                // @ignore-catch — 关闭旧 CLI Gateway 配置失败时忽略
              }
            }

            // Gateway 旧通道系统已于 2026-07 清理，由 channels/ 体系完全替代

            logger.info('[Phase 6] CoreAPI + Gateway 初始化完成');
          } catch (e) {
            void handleError(e, {
              module: 'boot:phase6',
              action: 'initCoreAPI',
            });
          }
        })(),
      ]);

      const failed = results.filter((r) => r.status === 'rejected').length;
      if (failed > 0) {
        logger.warning(
          `[Phase 6] ${failed} 个基础设施组件启动失败（均非关键）`
        );
      }
      logger.info('[Phase 6] 基础设施启动完成');
    },
    priority: 0,
    description: 'Cache, Channels, Security, Monitoring',
  });

  // ============================================================
  // Phase 7: 接口层启动（模式分发）
  // S3（2026-11-29，`.trae/specs/boot-pipeline-switch-plan.md` §4.2）：由 `main.ts`
  //   注册的启动器表查表分发；**缺注册 ⇒ 抛错并中止**（critical，fail-closed），
  //   不再静默回退 REPL（旧 `switch` 的 `default:` 分支即静默回退，属误导）。
  // ============================================================
  bootPipeline.register({
    id: 'interface:start',
    phase: BootPhase.INTERFACE_START,
    critical: true,
    handler: async (ctx: BootContext) => {
      logger.info(`[Phase 7] 接口层启动 — 模式分发: ${ctx.mode}`);
      const { dispatchLaunchMode } = await import('../launchModes.js');
      await dispatchLaunchMode(ctx);
    },
    priority: 0,
    description: 'CLI, API, WebSocket 等外部接口',
  });

  // ============================================================
  // Phase 8: 启动完成回调
  // 迁移自: launch() T3 延迟加载 + 性能报告
  // ============================================================
  bootPipeline.register({
    id: 'boot:complete',
    phase: BootPhase.BOOT_COMPLETE,
    handler: async (_ctx: BootContext) => {
      logger.info('[Phase 8] 启动完成');

      // 记录启动链路 SLO 报告
      try {
        const { getStartupChainProfiler } =
          await import('@modules/bootstrap/StartupChainProfiler.js');
        // 2026-10-09 lint 清理（台账 L-5）：原 `const sloReport = getStartupChainProfiler().generateSLOReport();`
        // 的返回值从未被使用，且 `formatSLOReport()` 为**纯函数**（`SprintPerformanceChecker.ts:338` 仅拼接字符串）
        // ⇒ 删除该死语句；真正有动作的是下方 `getFailures()` 的超标告警，保留。
        if (getStartupChainProfiler().getFailures().length > 0) {
          logger.warning('启动阶段存在性能红线超标', {
            failures: getStartupChainProfiler().getFailures().length,
          });
        }
      } catch {
        // @ignore-catch — 启动性能 profiler 不可用或未启用时跳过
      }

      try {
        const { profileReport } = await import('@openliri/infra/performance');
        profileReport();
      } catch {
        // @ignore-catch — 性能报告模块不可用或未启用时跳过
      }

      logger.info('[Phase 8] 启动管道完成');
    },
    priority: 0,
    description: '启动完成回调',
  });
}

/**
 * 执行完整启动管道（便捷入口）
 *
 * 注册标准处理器后执行管道，适合从 launch() 或测试中调用。
 *
 * @param options - 启动选项
 * @returns 启动结果
 */
export async function executePipeline(options?: {
  mode?: BootContext['mode'];
  args?: string[];
  debug?: boolean;
  verbose?: boolean;
  skipEnvInit?: boolean;
}) {
  registerStandardHandlers();
  return await bootPipeline.execute(options);
}
