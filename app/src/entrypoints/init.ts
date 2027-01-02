// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 环境初始化入口
 * 负责应用的初始化配置和系统设�?
 */

import {
  configManager,
  enableConfigs,
  getRuntimeConfig,
} from '@openliri/infra/config';
import { initializeCommands } from '@modules/commands';
import { profileCheckpoint, profileReport } from '@openliri/infra/performance';
// @ts-ignore
import * as gracefulShutdownModule from '@openliri/infra/utils/gracefulShutdown';
import { getMonitoringService } from '@openliri/infra/monitoring/index';
import { getLogger } from '@openliri/infra/monitoring';
import { ensureDataDirectories } from '@openliri/infra/environment';
import {
  getStartupChainProfiler,
  loadStartupConfig,
  formatConfigSummary,
  type StartupConfig,
} from '@modules/bootstrap';
import { isBuiltinModuleShadowObserve } from './builtinModuleShadowFlag';
import { runDeferredPrefetches } from './initDeferredPrefetches';

const { setupGracefulShutdown, registerShutdownHandler } =
  gracefulShutdownModule as unknown as {
    gracefulShutdown: () => void;
    setupGracefulShutdown: () => void;
    registerShutdownHandler: (handler: () => void) => void;
  };

const logger = getLogger('entrypoints:init');

/** 全局 startup 配置引用 */
let _startupConfig: StartupConfig | null = null;

/** 后台定时器引用数组，进程退出时统一清理 */
const backgroundTimers: ReturnType<typeof setInterval>[] = [];

// 注册退出钩子：清理所有后台定时器
registerShutdownHandler(() => {
  for (const t of backgroundTimers) clearInterval(t);
  backgroundTimers.length = 0;
});

/**
 * 获取已加载的 startup 配置
 */
export function getStartupConfig(): StartupConfig | null {
  return _startupConfig;
}

// 记录入口�?// 记录入口
profileCheckpoint('cli_entry');

// 记录导入完成
profileCheckpoint('main_imports_loaded');

// 记录环境变量加载
profileCheckpoint('env_vars_loaded');

/**
 * 从用户设置加载数据目录配置
 * 在应用启动时优先应用用户配置的数据目录
 */
async function loadUserDataDirectory(): Promise<void> {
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
  } catch (error) {
    logger.debug('加载用户数据目录配置失败（使用默认值）', { error });
  }
}

/**
 * @deprecated 环境初始化已集成到 ModuleRegistry.bootstrap()。
 * bootstrap() 内部通过 initializeEnvironment() 调用此函数，
 * 不再需要外部直接调用。将在未来版本中移除。
 */
export async function init(): Promise<void> {
  // 2026-12-08（知识库迁包）：先装配 knowledge 运行时端口（AI / 广播），
  // 后续 knowledge 调用（语义索引 / 编译 / 搜索）才有实现可用；测试期由 preload 同一映射。
  {
    const { registerKnowledgeRuntimePorts } =
      await import('../bootstrap/knowledgeRuntime');
    registerKnowledgeRuntimePorts();
  }
  // 记录初始化开�?
  profileCheckpoint('init_function_start');
  getStartupChainProfiler().markPhaseStart('env_init');

  // 0. 加载 startup.yaml（在 enableConfigs 之前，以影响配置加载行为）
  profileCheckpoint('startup_config_load_start');
  getStartupChainProfiler().markPhaseStart('startup_config');
  const startupResult = loadStartupConfig();
  _startupConfig = startupResult.config;
  if (startupResult.found) {
    logger.info(
      `startup.yaml 配置摘要: ${formatConfigSummary(startupResult.config)}`
    );
  }
  profileCheckpoint('startup_config_load_end');
  getStartupChainProfiler().markPhaseEnd('startup_config');

  // 1. 加载用户数据目录配置（在配置系统启用前）
  profileCheckpoint('load_user_data_dir_start');
  await loadUserDataDirectory();
  // P2-12（2026-12-05）：override 应用后复跑路径一致性检查（此前只在 override 前跑）。
  try {
    const { validatePathConsistency } =
      await import('@openliri/infra/environment');
    validatePathConsistency({ warn: (msg) => logger.warning(msg) });
    // P3（2026-12-05）：迁移时登记的旧目录清理在**本次启动**（override 已生效）执行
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
  profileCheckpoint('load_user_data_dir_end');

  // 2. 启用配置系统
  profileCheckpoint('load_settings_start');
  getStartupChainProfiler().markPhaseStart('config_load');
  enableConfigs();
  profileCheckpoint('load_settings_end');
  getStartupChainProfiler().markPhaseEnd('config_load');

  // 2.1. 确保所有数据目录结构完整（第二层 + 第三层子目录）
  // 此时 userDataDirOverride 已从设置加载，ensureDataDirectories 会使用正确路径
  ensureDataDirectories();

  // 2.1.2. 恢复日预算**用量状态**（P1：状态持久化，避免"重启即清零"绕过日限额；含 Token 计数与 USD 金额两轨）。
  // 需在 ensureDataDirectories 之后（数据目录就绪），且早于任何模型调用（早于模块初始化）。
  // 文件缺失/损坏由持久化层吞掉 ⇒ 从 0 起算，不阻塞启动。
  try {
    const { initDailyBudget } =
      await import('@modules/query/DailyBudgetManager.js');
    await initDailyBudget();
  } catch (error) {
    logger.warning('日预算状态恢复失败（不影响启动）', {
      error: String(error),
    });
  }

  // 2.1.1. D-227（2026-10-02，B12 `runtime -> app` 收口）：组合根为 CoreAPIImpl 注入 app 层能力包。
  // ⚠️ **必须早于任何 app 依赖访问** —— `init()` 内下方会构造 `SessionGateway`（其构造函数经
  // `getCoreAPI().createAutoCompactService()/getSessionCheckpointRef()` 触达注入包），且
  // `init()` 处于 `ModuleRegistry.bootstrap()` 的**环境初始化**阶段（早于模块初始化）。
  // 注册本身只存引用（`CoreAPIImpl` 懒解析），故与「创建 CoreAPI 单例」顺序无关。
  const { registerCoreApiAppDeps } =
    await import('@modules/bootstrap/pipeline/BootPipelineIntegrator.js');
  await registerCoreApiAppDeps();

  // 2.2. 设置优雅关闭
  profileCheckpoint('setup_graceful_shutdown_start');
  setupGracefulShutdown();
  profileCheckpoint('setup_graceful_shutdown_end');

  // 环境初始化阶段结束（配置 + 优雅关闭已就绪，后续是模块级并行加载）
  getStartupChainProfiler().markPhaseEnd('env_init');

  // 2.3. 角色存储端口必须早于工具系统预加载：AgentTool 构造即刷新可用子代理类型名，
  // 而 DIContainer 的 SPI 装配在环境初始化之后，晚注册会导致首次刷新失败并保留旧快照。
  {
    const { registerAgentRoleStorePort } = await import('./agentRoleStorePort');
    await registerAgentRoleStorePort();
  }

  // 3. 并行初始化其他核心系统（优化：最大化并行度）
  const [toolsResult, pluginsResult, commandsResult, monitoringResult] =
    await Promise.all([
      // 初始化工具系统
      (async () => {
        profileCheckpoint('load_tools_start');
        getStartupChainProfiler().markPhaseStart('tool_init');
        const startTime = Date.now();
        try {
          const { createToolManager } = await import('@modules/tools');
          createToolManager();
          const duration = Date.now() - startTime;
          if (duration > 1500) {
            logger.warning(`工具系统加载较慢: ${duration}ms`);
          }
          return { success: true, duration };
        } catch (error) {
          logger.warning('预加载工具系统失败', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_tools_end');
          getStartupChainProfiler().markPhaseEnd('tool_init');
        }
      })(),

      // 初始化插件系统（plugins/ PluginSystem 为唯一插件入口）
      // 2026-08-06 打通默认启用：移除 USE_LEGACY_EXTENSIBILITY 止血开关，
      // 插件系统默认 initialize（轻量操作：注册内核服务 + 链式回退，不加载插件代码）
      (async () => {
        profileCheckpoint('load_plugins_start');
        getStartupChainProfiler().markPhaseStart('extensibility_init');
        const startTime = Date.now();
        try {
          // 2026-12-08：插件运行时已迁 `@openliri/plugins`；工具侧能力由 app 注入端口。
          const { registerPluginToolRuntimeProvider } =
            await import('@openliri/plugins/host/pluginToolRuntimePort');
          const { getToolRegistry } = await import('../tools/ToolRegistry');
          const { isKnownToolCategory } =
            await import('../tools/toolCategories');
          const { registerRuntimeToolMeta, unregisterRuntimeToolMeta } =
            await import('../tools/runtimeToolMeta');
          registerPluginToolRuntimeProvider({
            getToolRegistry,
            isKnownToolCategory,
            registerRuntimeToolMeta,
            unregisterRuntimeToolMeta,
          });
          const { pluginSystem, registerPluginHostBuiltinModuleLifecyclePort } =
            await import('@modules/plugins');
          await pluginSystem.initialize();
          // A6-4-4：首批低风险模块（D5 batch1）的生命周期执行切换到 PluginHost；
          // 默认启用，显式 BUILTIN_MODULE_PLUGIN_HOST_SWITCH=off/false 时回退旧入口
          const switchValue = (
            getRuntimeConfig<string>('runtime.builtinModulePluginHostSwitch') ??
            ''
          )
            .trim()
            .toLowerCase();
          if (switchValue !== 'off' && switchValue !== 'false') {
            registerPluginHostBuiltinModuleLifecyclePort(pluginSystem);
          }
          // 2026-08-06 修复（Q1）：启动即发现并加载已安装文件插件（~/.pyapp/plugins/installed/），
          // 避免"插件装了但未被加载导致不可用"；加载失败不阻塞启动
          await pluginSystem.loadInstalledPlugins();
          // A6-4-3：内置模块影子登记与观察（默认关；仅 BUILTIN_MODULE_SHADOW=observe/true 启用，失败不影响启动）
          if (isBuiltinModuleShadowObserve()) {
            try {
              const { runBuiltinModuleShadowAtStartup } =
                await import('./builtinModuleShadowObservation');
              runBuiltinModuleShadowAtStartup(pluginSystem);
            } catch (shadowError) {
              logger.warning('内置模块影子登记失败（不影响启动）', {
                error: String(shadowError),
              });
            }
          }
          const duration = Date.now() - startTime;
          if (duration > 100) {
            logger.warning(`插件系统加载较慢: ${duration}ms`);
          }
          return { success: true, duration };
        } catch (error) {
          logger.warning('预加载插件系统失败', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_plugins_end');
          getStartupChainProfiler().markPhaseEnd('extensibility_init');
        }
      })(),

      // 初始化命令系�?
      (async () => {
        profileCheckpoint('load_commands_start');
        getStartupChainProfiler().markPhaseStart('command_init');
        const startTime = Date.now();
        try {
          await initializeCommands();
          const duration = Date.now() - startTime;
          if (duration > 50) {
            logger.warning(`命令系统加载较慢: ${duration}ms`);
          }
          return { success: true, duration };
        } catch (error) {
          logger.warning('预加载命令系统失败', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_commands_end');
          getStartupChainProfiler().markPhaseEnd('command_init');
        }
      })(),

      // 初始化监控服务
      (async () => {
        profileCheckpoint('load_monitoring_start');
        getStartupChainProfiler().markPhaseStart('monitoring_init');
        const startTime = Date.now();
        try {
          const monitoringService = getMonitoringService();
          monitoringService.start();
          const duration = Date.now() - startTime;
          if (duration > 50) {
            logger.warning(`监控服务加载较慢: ${duration}ms`);
          }
          return { success: true, duration };
        } catch (error) {
          logger.warning('预加载监控服务失败', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_monitoring_end');
          getStartupChainProfiler().markPhaseEnd('monitoring_init');
        }
      })(),

      // 初始化模型管理服务（DB Provider 创建 + 环境变量种子 + 同步到 Registry）
      (async () => {
        profileCheckpoint('load_providers_start');
        getStartupChainProfiler().markPhaseStart('provider_init');
        const startTime = Date.now();
        try {
          const { initializeModelManagementServices } =
            await import('../ai/ModelManagementBootstrap.js');
          await initializeModelManagementServices();
          const duration = Date.now() - startTime;
          if (duration > 50) {
            logger.warning(`模型管理服务初始化较慢: ${duration}ms`);
          }
          return { success: true, duration };
        } catch (error) {
          logger.warning('模型管理服务初始化失败', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_providers_end');
          getStartupChainProfiler().markPhaseEnd('provider_init');
        }
      })(),

      // 初始化 CoreAPI + Gateway 通道服务
      (async () => {
        profileCheckpoint('load_gateway_start');
        getStartupChainProfiler().markPhaseStart('gateway_init');
        const startTime = Date.now();

        // 检查 Gateway 断路器状态
        const { CircuitBreaker } =
          await import('@openliri/infra/diagnostics/CircuitBreaker');
        const gatewayBreaker = CircuitBreaker.getOrCreate('gateway-init', {
          maxFailures: 2,
          baseDelayMs: 10000,
          maxDelayMs: 300000,
        });
        if (gatewayBreaker.isOpen()) {
          logger.debug('Gateway 断路器已断开，跳过本次预加载', {
            cooldown: gatewayBreaker.getRemainingCooldown(),
          });
          profileCheckpoint('load_gateway_end');
          getStartupChainProfiler().markPhaseEnd('gateway_init');
          return { success: false, error: new Error('断路器已断开') };
        }

        try {
          // 根据 GlobalConfig.channels 决定 Gateway 通道服务启停
          const { configManager } = await import('@openliri/infra/config');
          const globalConfig = configManager.getGlobalConfig();
          const channelsConfig = globalConfig.channels;

          if (channelsConfig?.gateway?.enabled) {
            // Gateway 已启用 — 同步各通道入站开关到 CLI config
            try {
              const { cliConfigManager } = await import('../cli/config.js');
              const gatewayConfig = cliConfigManager.getGatewayConfig();
              gatewayConfig.telegram.enabled =
                channelsConfig.telegram?.enabled ?? false;
              gatewayConfig.websocket.enabled =
                (channelsConfig.qq?.enabled ?? false) ||
                (channelsConfig.discord?.enabled ?? false);
            } catch (err) {
              // 忽略
            }
          } else {
            // Gateway 未启用 — 强制关闭
            try {
              const { cliConfigManager } = await import('../cli/config.js');
              const gatewayConfig = cliConfigManager.getGatewayConfig();
              gatewayConfig.enabled = false;
              gatewayConfig.websocket.enabled = false;
            } catch (err) {
              // 忽略
            }
          }

          // 预创建 CoreAPI 单例（使用全局默认依赖）
          const { getCoreAPI } = await import('../runtime/api/CoreAPIImpl.js');
          getCoreAPI();

          // Gateway 旧通道系统已于 2026-07 清理，由 channels/ 体系完全替代
          // 保留断路器记录以维持监控兼容

          const duration = Date.now() - startTime;
          if (duration > 100) {
            logger.warning(`Gateway 服务加载较慢: ${duration}ms`);
          }
          gatewayBreaker.recordSuccess();
          return { success: true, duration };
        } catch (error) {
          gatewayBreaker.recordFailure();
          logger.debug('预加载 Gateway 服务失败（非关键）', { error });
          return { success: false, error };
        } finally {
          profileCheckpoint('load_gateway_end');
          getStartupChainProfiler().markPhaseEnd('gateway_init');
        }
      })(),
      // P2-13（2026-12-20）：权限运行时依赖必须在 init() 返回前完成注入 ——
      // 原实现放在延迟预加载里，启动早期首个权限检查可能拿不到 auditAutoAllow / inboxManager。
      // 注入入口由**入口**承担 ⇒ `service -> infra` 合法，避免 permission(infra) 反向依赖 runtime(service)。
      (async () => {
        try {
          const { unattendedMode } =
            await import('@openliri/service/runtime/UnattendedModeManager');
          const { inboxManager } =
            await import('@openliri/service/runtime/InboxManager');
          const { setPermissionRuntimeDeps } =
            await import('@openliri/infra/permission/PermissionChecker');
          // PR-3c（2026-10-23）：自动放行（沙箱豁免 / 会话 auto-local）的审计落盘。
          // 由**入口**注入 ⇒ `permission`(infra) 不静态导入 `security`（避免运行时环）。
          const { logSecurityAuditEvent } =
            await import('@openliri/infra/security');
          // P5-1（2026-10-28）：审批四段事件的落盘出口 —— 由入口注入 ⇒
          // `permission`(infra) 不静态依赖 `chat`(service)。开关在 sink 内按
          // `config.json → approvalFourStage.enabled`（默认关）判定。
          const { emitPermissionAutoAllowed, installApprovalAuditSink } =
            await import('@openliri/service/runtime/api/approvalAuditSink');
          setPermissionRuntimeDeps({
            unattendedMode,
            inboxManager,
            auditAutoAllow: (e) => {
              logSecurityAuditEvent({
                timestamp: new Date(),
                command: e.toolName,
                originalCommand: e.toolName,
                truncatedResult: e.detail,
                sessionContext: {
                  sessionId: e.sessionId ?? '',
                  taskDescription: 'tool approval',
                  // 语言无关取值（`normal` 属已登记状态词汇，避免在新文件新增出现点）
                  currentMode: 'auto',
                },
                matchedRules: [e.rule],
                behavior: 'allow',
                decision: 'auto_allowed',
                riskLevel: e.risk,
              });
              // P0 L52（2026-12-20）：`approval:auto` 同时落会话事件（回放可见）；
              // 沙箱豁免 / 评测领域放行保持只在 security-audit.log，避免高频事件膨胀。
              if (e.rule === 'approval:auto' && e.sessionId) {
                emitPermissionAutoAllowed(e.sessionId, {
                  toolName: e.toolName,
                  risk: e.risk,
                  rule: e.rule,
                  detail: e.detail,
                });
              }
            },
          });
          await installApprovalAuditSink();
        } catch (error) {
          logger.warning('权限运行时依赖注入失败（非关键）', { error });
        }
      })(),
    ]);

  // 2026-12-03：本地查询工具（session_lookup / get_tool_result / list_tool_calls）由执行入口
  // 短路返回、不进 ToolRegistry ⇒ 启动时登记运行期元数据，让可见性报表/设置页能看到其风险档
  // （仍标注「当前未加载」，如实反映覆写无效）。
  try {
    const { registerLocalQueryToolMeta } =
      await import('@modules/chat/manager/toolDefinitions');
    registerLocalQueryToolMeta();
    logger.info('本地查询工具元数据已登记', {
      tools: ['session_lookup', 'get_tool_result', 'list_tool_calls'],
    });
  } catch (error) {
    logger.warning('本地查询工具元数据登记失败（不影响启动）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // P0-2（2026-11-29 可达性收口）：把「用户工作流模板」域接入**生产启动链** ——
  // seam Provider（`template:<id>` 定义）+ 模型可见工具 `workflow:run-template`。
  // 此前两件事只在 `BootPipelineIntegrator` Phase 5 注册，而该管道**未被生产启动接线**
  // ⇒ 工具在 `/v1/tools` 不可达（11-26 盘点 §10.3）。两段均有独立 try/catch（幂等）。
  try {
    const { registerWorkflowTemplateDomain } =
      await import('@modules/workspace/workflowTemplateTool');
    const wired = await registerWorkflowTemplateDomain();
    logger.info('工作流模板域已接入（Provider / 工具）', {
      providerRegistered: wired.provider,
      toolRegistered: wired.tool,
    });
  } catch (error) {
    logger.warning('工作流模板域接入失败（不影响启动）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Phase 2 Task 2-2（2026-12-26）：子代理控制面工具（wait/interrupt/followup/resume/close）。
  // 运行期注册（不改变内置工具生成物），幂等。
  try {
    const { registerAgentControlTools } =
      await import('@modules/tools/agentControlTools');
    const registered = registerAgentControlTools();
    logger.info('子代理控制面工具已接入', { registered });
  } catch (error) {
    logger.warning('子代理控制面工具接入失败（不影响启动）', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 4. 启动延迟预加载（非阻塞）
  profileCheckpoint('start_deferred_prefetches_start');
  getStartupChainProfiler().markPhaseStart('deferred_prefetch_start');
  startDeferredPrefetches();
  profileCheckpoint('start_deferred_prefetches_end');
  getStartupChainProfiler().markPhaseEnd('deferred_prefetch_start');

  // 记录初始化结束
  profileCheckpoint('init_function_end');

  // 记录应用准备就绪
  profileCheckpoint('app_ready');
  getStartupChainProfiler().markPhaseStart('app_ready');
  getStartupChainProfiler().markPhaseEnd('app_ready');

  // 生成性能报告
  profileReport();

  // 输出启动链路 SLO 报告
  const sloReport = getStartupChainProfiler().generateSLOReport();
  if (getStartupChainProfiler().getFailures().length > 0) {
    logger.warning('启动阶段存在性能红线超标', {
      failures: getStartupChainProfiler().getFailures().length,
    });
  }
}

/**
 * 启动延迟预加载（实现见 initDeferredPrefetches.ts；保留本入口供启动链与源码回归锁引用）。
 */
async function startDeferredPrefetches(): Promise<void> {
  await runDeferredPrefetches(backgroundTimers);
}

export default { init };
