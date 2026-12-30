/**
 * main launch 主流程装配（P3-3 #1824/#1829 自 main.ts 抽出）
 */
import './bootstrap/initVariantFlags';

import {
  profileCheckpoint,
  profileReport,
  profilePhaseStart,
  profilePhaseEnd,
  getPhaseSummary,
} from '@openliri/infra/performance/StartupProfiler';
import {
  flush,
  setGlobalConfigProvider,
  setGlobalBufferConfig,
} from '@openliri/infra/monitoring/logs/Logger';
import { LogConfigManager } from '@openliri/infra/monitoring/logs/config/LogConfig';
import {
  startMdmPrefetch,
  // 2026-11-12：HTTP 优雅关闭入口的宿主侧接线（`POST /v1/system/shutdown`）
  registerShutdownRequester,
} from '@modules/infrastructure';
import {
  installExitRecorder,
  logStartupContext,
  readLastExit,
  recordAbnormalExit,
} from '@openliri/infra/runtimeHost';
import { registerKernelLazyLoaders } from './bootstrap/registerKernelLazyLoaders';
import { initAppStateMachine } from '@openliri/infra/state/app/AppLifecycle';
import { startKeychainPrefetch } from '@modules/infrastructure';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
} from 'fs';
import { join } from 'path';
import {
  resolveProjectRoot,
  resolveDataDir,
  resolveOutputDir,
  resolveDownloadsDir,
  resolvePyappHome,
  ensureDataDirectories,
  validatePathConsistency,
} from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';
import { getLogger, Logger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { isAbortReason } from '@modules/query';
import {
  ensureEnvFileExists,
  checkCriticalDependencies,
  checkFirstRunAndOnboard,
  probeConfigBackupState,
  wireConstantsDeps,
  wireDaemonDeps,
  wireSecurityDeps,
  wireUtilsDeps,
  wireAnalyticsDeps,
} from './bootstrap/preflight.js';
import {
  createBootStepContext,
  type BootStepFailure,
} from './bootstrap/bootContext';
import type { BootStepRunner } from './bootstrap/bootStepTypes';
import {
  bootstrapModuleSystem,
  runT1ViaPipeline,
  shouldUseBootPipeline,
} from './bootstrap/bootT1Pipeline';
import {
  registerLaunchMode,
  type LaunchModeContext,
} from './bootstrap/launchModes';
import {
  initializeObservability,
  hydrateContextStore,
} from './bootstrap/observabilitySteps';
import {
  injectTrustedWorkspaces,
  loadModelRegistry,
  startLocalModelProviders,
} from './bootstrap/modelRuntimeSteps';
import { initializeNotifications } from './bootstrap/notificationSteps';
import { initializeSmartRouter } from './bootstrap/smartRouterStep';
import { initializeAgentRuntime } from './bootstrap/agentRuntimeSteps';
import { startPdcaPreheat } from './bootstrap/pdcaPreheatStep';
import {
  awaitCriticalPrefetches,
  startAcpModuleBridge,
  startEnvironmentProfileProbe,
  startOAuthPrefetch,
} from './bootstrap/prefetchSteps';
import {
  LaunchOptions,
  setupWindowsSecurity,
  checkSingletonInstance,
  LaunchMode,
} from './mainRuntimeGuard';
import { launchREPL } from './mainRepl';
import { resolveDefaultTiersFromDb } from './mainModelConfig';
import {
  launchMCPServer,
  reportBootCompletion,
  launchDaemon,
  launchTest,
  launchHealthcheck,
} from './mainLaunchModes';

const logger = getLogger('main');

export function toLaunchOptions(
  mode: LaunchMode,
  ctx: LaunchModeContext
): LaunchOptions {
  return { mode, args: ctx.args, debug: ctx.debug, verbose: ctx.verbose };
}

/**
 * S3（2026-11-29，`.trae/specs/boot-pipeline-switch-plan.md` §4.2）：把 5 个模式启动器
 * 注册到启动管道的 Phase 7 分发表（原样复用现有启动器，不新增第二套实现）。
 *
 * 管道自身是否启用由 S4 的 `LIRI_BOOT_PIPELINE` 开关控制 ⇒ 此处注册无运行时副作用。
 */

export function registerLaunchModes(): void {
  registerLaunchMode(LaunchMode.REPL, (ctx) =>
    launchREPL(toLaunchOptions(LaunchMode.REPL, ctx))
  );
  registerLaunchMode(LaunchMode.MCP, (ctx) =>
    launchMCPServer(toLaunchOptions(LaunchMode.MCP, ctx))
  );
  registerLaunchMode(LaunchMode.DAEMON, (ctx) =>
    launchDaemon(toLaunchOptions(LaunchMode.DAEMON, ctx))
  );
  registerLaunchMode(LaunchMode.TEST, (ctx) =>
    launchTest(toLaunchOptions(LaunchMode.TEST, ctx))
  );
  // healthcheck 无参数（打印版本后确定性退出 0，L-12.1）
  registerLaunchMode(LaunchMode.HEALTHCHECK, () => launchHealthcheck());
}

export async function launch(options: LaunchOptions): Promise<void> {
  // S3：先向启动管道登记 5 个模式启动器（S4 起 `executePipeline()` 的 Phase 7 查表分发）
  registerLaunchModes();

  // 统一数据根目录：确保 LIRI_HOME 已设置，所有下游模块使用一致路径
  if (!process.env.LIRI_HOME) {
    process.env.LIRI_HOME = resolvePyappHome();
  }
  validatePathConsistency({ warn: (msg) => logger.warning(msg) });
  setupWindowsSecurity();

  // 确保 .env 文件存在（除 healthcheck 外所有模式通用）
  // 从 .env.example 自动创建，避免新环境部署时因缺少 .env 而启动失败。
  // healthcheck = 发布流水线的**干净环境只读冒烟**（便携包不得向自身目录写入）
  // ⇒ 跳过自举，避免在包内生成 app/.env 触发「包内无写入」断言（L-12.1）。
  // P1 解环（2026-11-01）：`constants` 不再 import `config`、`monitoring`、`memory`
  // 的同层实现，相关能力在此注入（所有模式都要接）
  wireConstantsDeps();
  wireDaemonDeps();
  wireSecurityDeps();
  wireUtilsDeps();
  wireAnalyticsDeps();
  if (options.mode !== LaunchMode.HEALTHCHECK) {
    ensureEnvFileExists();
  }

  // 单实例锁检查（PID 文件锁），防止多实例启动导致通道双回复
  checkSingletonInstance();

  // 根因 C：退出信息记录 — 启动时输出上次退出信息（区分手动 vs 崩溃），
  // 并注册退出监听（beforeExit/信号/异常），记录到 ~/.pyapp/data/last-exit.json
  installExitRecorder();
  logStartupContext();

  // §十 阶段 A：AppStateMachine 接线（注册 + 快照恢复 + 状态变更落盘）
  // 崩溃恢复/后台任务等关键节点通过 AppLifecycle 驱动全局状态
  initAppStateMachine();

  // 项3（会话排查 2026-08-13）：崩溃转储——uncaughtException/unhandledRejection 时
  // 同步写崩溃现场到 ~/.pyapp/data/crashes/crash-<ts>.json，补充日志留存的取证能力
  // （进程信息/堆栈/内存/参数），与日志留存等价满足取证需求。
  // 同步写：崩溃时事件循环可能即将终止，异步落盘不可靠。
  function writeCrashDump(
    type: 'uncaughtException' | 'unhandledRejection',
    error: unknown
  ): void {
    try {
      const dir = join(resolveDataDir(), 'crashes');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const file = join(dir, `crash-${ts}.json`);
      const err = error instanceof Error ? error : new Error(String(error));
      const dump = {
        timestamp: new Date().toISOString(),
        type,
        pid: process.pid,
        platform: process.platform,
        nodeVersion: process.version,
        uptimeMs: Math.round(process.uptime() * 1000),
        message: err.message,
        stack: err.stack,
        raw: String(error),
        memory: process.memoryUsage(),
        argv: process.argv,
      };
      writeFileSync(file, JSON.stringify(dump, null, 2), 'utf8');
      // 排查日志：转储写入成功（崩溃边缘用 console 而非 logger，避免依赖未初始化的模块）
      console.error(
        `[crash-dump] 崩溃转储已写入: ${file}（${type}，错误: ${err.message.slice(0, 200)}，${dump.stack ? `堆栈长度 ${dump.stack.length} 字符` : '无堆栈'}）`
      );
    } catch (e) {
      // 转储失败不阻塞原有兜底逻辑，仅输出 stderr
      console.error('[crash-dump] 写入崩溃转储失败', e);
    }
  }

  // 全局未捕获异常兜底（handleError 标准化处理）
  // 在模块系统初始化之前注册，确保早期启动阶段的错误也能被捕获
  {
    // 标记是否已执行退出逻辑
    let fatalExiting = false;

    process.on('uncaughtException', (error: Error) => {
      // 避免递归死循环
      if (fatalExiting) {
        process.exit(1);
      }
      fatalExiting = true;

      writeCrashDump('uncaughtException', error);
      logger.error('uncaughtException', error);

      // 动态 import handleError（模块系统可能尚未初始化，使用动态导入降低依赖风险）
      import('@openliri/infra/error/handleError')
        .then(({ handleError }) =>
          handleError(error, {
            module: 'app:top',
            action: 'uncaughtException',
          })
        )
        .catch(() => {
          // handleError 导入失败时，至少记录到 stderr
          logger.error('handleError 不可用', { error: String(error) });
        })
        .finally(() => {
          process.exit(1); // 不可恢复，退出
        });
    });

    process.on('unhandledRejection', (reason: unknown) => {
      // ABORT-HANDLER（2026-08-30）：AbortError 是用户停止/会话切换/压缩超时等
      // 预期中断在 abort 风暴（多流 promise 同时 settle）时产生的孤儿 rejection，
      // 非缺陷（实测循环期间 05:34 一次）。降级 warn 记录，不报 ErrorTracker——
      // 避免"正常取消操作"被误报为错误污染告警；@ignore-catch 等价说明（预期路径）。
      //
      // 判据收敛（2026-09-25，据 `dev_docs/error_repairs/last-exit-20260925-0154Z.md` 溯源）：
      // 原实现**内联**判据只认 `DOMException`/`Error` 形态 ⇒ **裸字符串**
      // `SYSTEM_ABORT_REASON`（`abort(reason)` 传字符串时该字符串本体会作为 rejection
      // reason 外泄）漏判，被误记为真异常（崩溃转储 + UNHANDLED_ERROR/medium）。
      // 现统一走 `@modules/query` 的 `isAbortReason()`（单一事实源，与循环侧的
      // `system_aborted` 判定同源），并保持"不放过任意含 abort 的字符串"的收窄口径。
      if (isAbortReason(reason)) {
        // ② 收口（2026-09-25，`.trae/specs/system-abort-reason-hardening.md` §6.5 缺口）：
        // 该分支**不再写崩溃转储**（① 的意图），若只记 `String(reason)` 则**不含 stack** ⇒
        // ② 让 reason 携带的栈在运行时**无处可见**。故此处补记 stack：`String(undefined)`
        // 之外的唯一可定位出口，且仅在 reason 本身是 Error 时才有（字符串形态无栈）。
        logger.warn('unhandledRejection（AbortError 预期中断）', {
          reason: String(reason),
          ...(reason instanceof Error && reason.stack
            ? { stack: reason.stack }
            : {}),
        });
        return;
      }

      writeCrashDump('unhandledRejection', reason);
      logger.error('unhandledRejection', { reason: String(reason) });

      import('@openliri/infra/error/handleError')
        .then(({ handleError }) =>
          handleError(reason, {
            module: 'app:top',
            action: 'unhandledRejection',
          })
        )
        .catch(() => {
          logger.error('handleError 不可用（unhandledRejection）', {
            reason: String(reason),
          });
        });
      // 不退出进程，unhandledRejection 可能是非致命的
    });
  }

  // 注册全局日志配置提供者：后续所有 Logger 实例自动启用文件写入
  setGlobalConfigProvider(() => {
    const logCfg = LogConfigManager.getInstance().get();
    const fileTarget = logCfg.targets.find((t) => t.type === 'file');
    return {
      fileOutput: Boolean(fileTarget), // 原写死 true ⇒ 测试/无文件目标也写盘
      logFile: fileTarget?.path,
      level: logCfg.level,
      format: logCfg.format as 'text' | 'json',
      colorize: logCfg.colorize,
      otelTraceEnabled: logCfg.otelTraceEnabled,
    };
  });

  // 注册全局缓冲区配置，与 LogConfig 中的 maxBufferSize/flushInterval 对齐
  setGlobalBufferConfig(
    LogConfigManager.getInstance().get().maxBufferSize,
    LogConfigManager.getInstance().get().flushInterval
  );

  profileCheckpoint('launch_start');
  profilePhaseStart('launch_total');

  try {
    logger.info(`应用启动 - 模式: ${options.mode}`);

    // P2（core 独立包）：先推送内核「按需加载清单」，再进入任何模块初始化
    registerKernelLazyLoaders();

    // T0: 启动并行预读取（不阻塞模块初始化）
    profileCheckpoint('T0_preroll_start');
    profilePhaseStart('T0_preroll');
    startMdmPrefetch();
    // #1267：OAuth 持久化令牌预加载 + API 预连接（非阻塞；失败只告警）
    void startOAuthPrefetch({ logger });
    if (process.platform === 'darwin') {
      startKeychainPrefetch(
        ['Liri', 'com.liri.api-key'],
        configManager.env('USER') || ''
      );
    }
    profilePhaseEnd('T0_preroll');
    profileCheckpoint('T0_preroll_end');

    // 启动时关键依赖完整性校验（非阻塞，缺失时输出修复指引）
    checkCriticalDependencies();

    // 配置备份可发现性探测（只读；供诊断包读取最近备份路径/时间，交互式不打印）
    probeConfigBackupState();

    // 注册工具调用解析器（Hermes / InvokeXml / LlamaJson 等）
    // 必须在 TAORLoop / ChatManager 使用 parserRegistry.parseFallback() 前注册
    import('./ai/parsers/registerParsers.js')
      .then(({ registerAllParsers }) => registerAllParsers())
      .catch((err) => {
        logger.warning('工具调用解析器注册失败（非致命）', {
          error: String(err),
        });
      });

    // Phase 3 token-tracking-unification: 启动时预加载 tiktoken wasm
    // 不在首次 API 请求路径上 lazy init，失败时 30s 自动重试
    import('@modules/tokenBudget/tokenizer/TiktokenEstimator')
      .then(({ preloadTiktoken }) => preloadTiktoken())
      .catch((err) => {
        logger.warning('Tiktoken 预加载失败（非致命）', { error: String(err) });
      });

    // T1: 模块系统初始化
    profileCheckpoint('module_init_start');
    profilePhaseStart('T1_module_init');

    // 灰度回退已移除
    if (process.env.LIRI_USE_LEGACY_MODULE_SYSTEM === '1') {
      logger.error('V1 旧版模块系统已移除。请使用默认 V2 路径启动。');
      process.exit(1);
    }

    // V2 统一路径：使用 DIContainer.bootstrap()
    // 显示加载提示（在 T1 执行期间给用户进度反馈）
    process.stdout.write('⏳ Liri 正在加载模块...\r');

    // S4（2026-11-29）：模块系统启动抽到 `bootstrap/bootT1Pipeline.ts`，
    // 内联路径与管道路径共用同一实现（惰性回调 + 启动时序不变）。
    await bootstrapModuleSystem(options);

    // 清除加载提示行
    process.stdout.write('\x1b[K');

    // #2659：配置系统启用后原子自增启动次数（失败只告警，不阻断启动）
    try {
      const startups = configManager.incrementNumStartups();
      if (startups === null) {
        logger.warn('internal.numStartups 自增失败（配置不可写或未启用）');
      } else {
        logger.debug('internal.numStartups 已更新', { numStartups: startups });
      }
    } catch (err) {
      logger.warn('internal.numStartups 自增异常（忽略）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // 模块初始化失败汇总（启动末尾统一报告）
    // S1（2026-11-29）：步骤执行器与失败清单收敛到 `bootstrap/bootContext.ts` 的**唯一实现**
    // S4（2026-11-29）：`LIRI_BOOT_PIPELINE=1` ⇒ T1 改由启动管道调度（两轨共用同一组步骤函数）
    let initFailures: BootStepFailure[];

    if (shouldUseBootPipeline()) {
      logger.info('启动轨道: BootPipeline（LIRI_BOOT_PIPELINE=1）');
      const t1 = await runT1ViaPipeline({
        mode: options.mode,
        args: options.args,
        debug: options.debug,
        verbose: options.verbose,
        logger,
        resolveDefaultTiers: resolveDefaultTiersFromDb,
      });
      initFailures = t1.failures;
      // 关键阶段（模块系统启动）失败：与内联路径"bootstrap 抛错即中止启动"同义
      if (!t1.success) {
        throw new Error('启动管道在关键阶段失败（详见上文日志）');
      }
    } else {
      const bootSteps = createBootStepContext({ logger });
      initFailures = bootSteps.failures;

      /** 统一的模块初始化包装器，失败时记录到 initFailures 而非静默吞异常 */
      const wrapInit: BootStepRunner = async (module, fn, opts) => {
        await bootSteps.runStep(module, fn, opts);
      };

      // S0：T1 步骤函数的共用依赖（`run` = 现有 wrapInit；S1 起换成 BootContext.runStep）
      const stepDeps = { logger, run: wrapInit };

      // OTel 观测系统 + Trace 引擎 + LLM 调用跟踪器
      await initializeObservability(stepDeps);

      profilePhaseEnd('T1_module_init');
      profileCheckpoint('module_init_end');

      // Phase 2.7: 从 JSONL 恢复 ContextStore 持久化数据（失败不阻塞启动）
      hydrateContextStore();

      // T1.2: `LIRI_TRUSTED_WORKSPACE` → `permission.trustedWorkspaces`（仅合并该字段）
      injectTrustedWorkspaces();

      // T1.25: 加载模型配置（DB 优先，空库回退 YAML）
      await loadModelRegistry(stepDeps);

      // T1.25.1–3: llama.cpp / Ollama / 官方价格同步（均非阻塞）
      startLocalModelProviders(stepDeps);

      // T1.26: 通知持久化 + 预算档位告警端口 + 主动消息运行时
      await initializeNotifications(stepDeps);

      // T1.5: 等待关键预读取完成
      await awaitCriticalPrefetches();

      // T1.75: 初始化 ACP 模块桥接（非阻塞，失败不影响主流程）
      startAcpModuleBridge(stepDeps);
      // T1.76: 环境能力探测（非阻塞；结果注入系统提示）
      startEnvironmentProfileProbe(stepDeps);

      // T1.8: 初始化 SmartRouter 智能路由（非阻塞，失败不影响主流程）
      await initializeSmartRouter({
        ...stepDeps,
        resolveDefaultTiers: resolveDefaultTiersFromDb,
      });

      // Phase 3 + 自主执行运行时：连接校验 → SelfWake → AlwaysOn → 启动恢复
      // → 目标续接 → 计划续跑（顺序不可换，见步骤实现内的注释）
      await initializeAgentRuntime(stepDeps);

      // PDCA：检查点迁移 / 启动扫描 / 审批过期收口 / 留存清理（**必须在模式分发之前**：
      // DAEMON 在 launchDaemon() 末尾永久挂起，launch() 尾部在其下永不执行）
      startPdcaPreheat(stepDeps);

      // T1.9（2026-12-13，单一事实源）：模块治理表 → 权限层风险声明的唯一接线。
      // 必须在**模式分发之前**：REPL / MCP / DAEMON 三种模式的首个工具调用都要读到它；
      // 缺这一步 ⇒ 运行期注册工具（media_* 等）一律 `undeclared` ⇒ 只读工具每次调用进 Inbox。
      const { installRuntimeToolRiskBridge } =
        await import('./tools/runtimeToolRiskBridge');
      installRuntimeToolRiskBridge();
    }

    // T2: 模式分发 + 后台延迟加载
    profileCheckpoint('T2_dispatch_start');
    profilePhaseStart('T2_dispatch');
    switch (options.mode) {
      case LaunchMode.REPL:
        await launchREPL(options);
        break;
      case LaunchMode.MCP:
        await launchMCPServer(options);
        break;
      case LaunchMode.DAEMON:
        await launchDaemon(options);
        break;
      case LaunchMode.TEST:
        await launchTest(options);
        break;
      case LaunchMode.HEALTHCHECK:
        launchHealthcheck();
        break;
      default:
        logger.warning(`未知启动模式: ${options.mode}，使用 REPL 模式`);
        await launchREPL(options);
        break;
    }
    profilePhaseEnd('T2_dispatch');
    profileCheckpoint('T2_dispatch_end');

    // T3: 延迟模块加载已由 ModuleRegistry.bootstrap() 内部调度
    // 不再需要在此重复调用 scheduleDeferredModules()
    profilePhaseEnd('launch_total');

    // 启动完成汇总（阶段耗时 + 初始化失败 + 就绪标记 + profileReport）
    // 2026-09-29（台账「另案 ⑦」）：抽成 `reportBootCompletion()` 以便 DAEMON 复用
    //（DAEMON 下本尾部永不执行）。
    await reportBootCompletion(initFailures);
  } catch (error) {
    // 增强错误日志：记录原始错误类型和栈信息
    logger.error('launch 捕获到未处理异常', {
      errorType: typeof error,
      errorName: (error as Error)?.name ?? 'N/A',
      errorMessage: (error as Error)?.message ?? String(error),
      errorStack: (error as Error)?.stack?.slice(0, 1000) ?? 'N/A',
      isErrorInstance: error instanceof Error,
    });

    await (
      await import('@openliri/infra/error/handleError')
    ).handleError(error, { module: 'app:main', action: 'launch' });
    profileCheckpoint('launch_error');
    profileReport();

    // 写入启动错误日志供客户端读取展示
    try {
      const { writeFileSync } = await import('fs');
      const { join } = await import('path');
      const { resolveLogsDir } = await import('@openliri/infra/environment');
      const logPath = join(resolveLogsDir(), 'startup-error.log');
      writeFileSync(
        logPath,
        `${new Date().toISOString()} 启动失败\n${String(error)}\n`
      );
    } catch (err) {
      /* 静默 */
    }

    process.exit(1);
  }
}

/**
 * 默认启动函数（由 `pyapp.ts` 经 `await import('./main')` 调用）
 */
