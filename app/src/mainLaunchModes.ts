/**
 * main 各启动模式（daemon/mcp/test/healthcheck；P3-3 #1824/#1829 自 main.ts 抽出）
 */
import './bootstrap/initVariantFlags';
import { setActiveHttpService } from './mainRuntimeGuard';

import {
  profileCheckpoint,
  profileReport,
  profilePhaseStart,
  profilePhaseEnd,
  getPhaseSummary,
} from '@openliri/infra/performance/StartupProfiler';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import { configManager } from '@openliri/infra/config';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
import {
  resolveProjectRoot,
  resolveDataDir,
  resolveOutputDir,
  resolveDownloadsDir,
  resolvePyappHome,
  ensureDataDirectories,
  validatePathConsistency,
} from '@openliri/infra/environment';
import { modelRouter } from '@modules/ai';
import type { LocalHTTPService } from '@modules/infrastructure';
import { resolveHttpPort } from '@openliri/kernel';
import {
  getInstanceLockPath,
  parseInstanceLock,
  publishInstanceEndpoint,
  releaseInstanceLock,
  writeInstanceLock,
} from '@openliri/infra/runtimeHost';
import {
  APP_VERSION,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
} from '@openliri/infra/constants';
import { LaunchOptions } from './mainRuntimeGuard';
import { initializeMediaModule, launchREPL } from './mainRepl';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('main');

export async function launchMCPServer(options: LaunchOptions): Promise<void> {
  const { startMCPServer } = await import('./entrypoints/mcp');
  await startMCPServer(
    resolveProjectRoot(),
    options.debug ?? false,
    options.verbose ?? false
  );
}

/**
 * 启动完成汇总（2026-09-29，台账「另案 ⑦」）。
 *
 * **为什么抽成函数**：DAEMON 模式下 `launch()` 的**尾部永不执行** —— `launchDaemon()` 末尾
 * `await new Promise(...)` 永久挂起等待 SIGINT/SIGTERM ⇒ 原本写在 `launch()` 尾部的
 * 「启动完成 + 阶段耗时 + 模块初始化失败汇总 + `_appReady` 兜底 + `profileReport()`」
 * 在 DAEMON 下**从未产出**（实测：daemon 启动日志无「启动完成」行）。
 * 现由两处调用：① `launch()` 尾部（CLI/REPL/MCP/TEST）；② `launchDaemon()` 就绪点。
 *
 * @param initFailures 模块初始化失败清单（仅 `launch()` 持有；DAEMON 调用点传空数组）
 */
export async function reportBootCompletion(
  initFailures: Array<{ module: string; error: string }> = []
): Promise<void> {
  const { totalDuration, phaseSummary } = getPhaseSummary();
  const significantPhases = phaseSummary.filter((s) => s.duration >= 1.0);
  logger.info(`启动完成 (${totalDuration.toFixed(0)}ms)`);
  for (const summary of significantPhases) {
    logger.info(
      `  ${summary.phase}: ${summary.duration.toFixed(1)}ms (${(summary.ratio * 100).toFixed(1)}%)`
    );
  }

  // 汇总报告：模块初始化失败（非致命）
  if (initFailures.length > 0) {
    logger.warning(`${initFailures.length} 个模块初始化失败（非致命）`, {
      modules: initFailures.map((f) => f.module),
      errors: initFailures.map((f) => f.error),
    });
  }

  // 标记应用已就绪，HTTP 服务开始接受业务请求（幂等：DAEMON 下 launchDaemon 已设过一次）
  try {
    const { LocalHTTPService } =
      await import('./infrastructure/http/LocalHTTPService.js');
    LocalHTTPService._appReady = true;
  } catch {
    // @ignore-catch: LocalHTTPService 导入失败不影响主流程
  }

  profileReport();
}

/**
 * 启动后台守护进程模式
 * @deprecated 启动路径已统一到 ModuleRegistry.bootstrap()。
 * init() 由 bootstrap() 内部调用，此函数仅保留模式分发逻辑。
 */
export async function launchDaemon(options: LaunchOptions): Promise<void> {
  logger.info('后台守护进程模式启动（常驻模式，不启动 REPL 交互）');

  // 2026-11-09（真机实证）：DAEMON 是**唯一**不经过 `launchREPL` 的模式，此前从未调用
  // `modelRouter.initFromDb()`（日志中 `ModelRouter: DB 初始化完成` 只出现在 REPL 启动里）。
  // 后果：任务配置缓存与 UUID→模型名映射都为空，HTTP 就绪后前几次 `resolve()` 返回 ''
  // ⇒ 路由静默退化到 hardcoded-default（`resolveModelRoute` 日志 `model:(空)`），
  // 待 `refreshTaskCache()` / 命中兜底预加载后才恢复，并刷出 `UUID缓存未命中` 告警。
  // 必须在 HTTP 启动前完成：请求一到就可能触发 resolve。
  await modelRouter.initFromDb();

  // 2026-12-13（方案C）：DAEMON 是**唯一不经过 `launchREPL` 的模式**，媒体工具必须在此
  // 自行注册，否则桌面端（daemon 后端）的 `media_*` 恒为未注册。
  await initializeMediaModule();

  // DAEMON 模式复用与 REPL 完全一致的 HTTP 启动链路（端口解析优先级、startHTTPServer）：
  //   CLI --http-port > env LIRI_HTTP_PORT > 默认 18990
  // 之前走 launchRepl(useLegacyRepl=true) 的问题：后台 no-tty 下 stdin EOF 立即触发
  //   REPL 退出 → launchDaemon return → HTTP 没 listen 进程就自杀 → 前端 127.0.0.1:18990 连不上
  // 端口解析 + 占用顺延 + 实际端口写回 env 统一在 `startLaunchHTTPServer`（同 launchREPL）
  const httpHost = readUtilEnv('LIRI_HTTP_HOST')?.trim() || LOCAL_HTTP_HOST;
  let httpPort = resolveHttpPort();

  const { startHTTPServer, startLaunchHTTPServer } =
    await import('./entrypoints/http-server');
  let httpService: Awaited<ReturnType<typeof startHTTPServer>> | null = null;
  try {
    const started = await startLaunchHTTPServer(options.args, httpHost);
    httpService = started.service;
    httpPort = started.port;
    publishInstanceEndpoint(httpPort, httpHost);
    if (started.shifted) {
      logger.warning(
        `首选端口被占用，HTTP 已顺延到 ${httpPort}（已写入实例锁 http://${httpHost}:${httpPort}）`
      );
    }
    setActiveHttpService(httpService);
    configManager.setEnv('LIRI_HTTP_STARTED', '1');
    logger.info(`HTTP 服务已启动: http://${httpHost}:${httpPort}`);
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e);
    logger.error('DAEMON 模式 HTTP 服务启动失败', {
      error: errMsg,
      stack: e instanceof Error ? e.stack : undefined,
    });
    console.error(
      `\n[ERROR] DAEMON HTTP 启动失败 (端口 ${httpPort}): ${errMsg}`
    );
  }

  // DAEMON 语义等价于 --http-only：HTTP 就绪后手动标记 _appReady（否则请求 503）
  if (httpService) {
    try {
      const { LocalHTTPService } =
        await import('./infrastructure/http/LocalHTTPService.js');
      LocalHTTPService._appReady = true;
    } catch {
      // @ignore-catch — 就绪标记失败不影响进程存活；下方 `reportBootCompletion()` 会再设一次
      //（2026-09-29 台账「另案 ⑦」：原注释称"launch() 末尾会再设一次兜底"，但 DAEMON 下
      // `launch()` 尾部**永不执行** ⇒ 那个兜底并不存在，故改为本模式内的自兜底）
    }
    // 2026-12-26（根因修复）：此前 installDaemonHealthProbe 全仓 0 调用者 ⇒
    // runtime-health.json 停在 2026-11-08。HTTP 就绪后启动心跳探针 + 就绪探测。
    try {
      const { installDaemonHealthProbe } =
        await import('./entrypoints/daemonHealthProbe.js');
      await installDaemonHealthProbe(httpHost, httpPort);
    } catch (err) {
      // @ignore-catch — 探针接线失败不阻塞 DAEMON 常驻
      logger.warning('DAEMON 健康探针接线失败（非阻塞）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // DAEMON 常驻模式下启动全局 Cron 调度器（此前 DAEMON 只起 HTTP，定时任务全挂）
  // KB-CRON-DAEMON（2026-08-29）：复用 startCronEngine（REPL 同款 AI 执行器 + SQLite 持久化）
  try {
    const { startCronEngine } = await import('./tasks/cron/startCronEngine');
    const cronEngineResult = await startCronEngine();
    if (cronEngineResult.realExecutor) {
      logger.info('Cron 调度器已启动（AI 执行引擎就绪）', {
        providerName: cronEngineResult.providerName,
      });
    } else {
      logger.warn('Cron 调度器已启动（默认执行模式 — 无 AI Provider 可用）');
    }
  } catch (err) {
    // @ignore-catch — cron 启动失败不阻塞 DAEMON 常驻
    logger.error('Cron 调度器启动失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // R5（2026-11-17）：本周未收录命令的**非阻塞**提示（DAEMON 无 UI ⇒ 只记日志；
  // 桌面端由 `GET /v1/permissions/rules` 的 `unknownCommandSuggestions` 提供给设置页）
  void (async () => {
    try {
      const { readUnknownCommandDigest, formatUnknownCommandNotice } =
        await import('@openliri/infra/permission');
      const digest = readUnknownCommandDigest({ sinceDays: 7, top: 1 });
      const notice = formatUnknownCommandNotice(digest);
      if (notice && digest) {
        logger.warn(notice, {
          headCount: digest.headCount,
          sampleCount: digest.sampleCount,
        });
      }
    } catch {
      // @ignore-catch — 启动提示属旁路观测（CS03：不因此影响常驻）
    }
  })();

  // 通道运行时（2026-11-05）：与 REPL 共用同一实现 —— 否则 daemon 下渠道永不注册/连接
  const { startChannelRuntime: startChannelsForDaemon } =
    await import('./entrypoints/channelRuntime');
  await startChannelsForDaemon();

  // 2026-12-26（根因修复）：启动时主动清扫过期 compaction 锁（旧实现只在同会话
  // 再次 acquire 时清理 ⇒ 2026-10-27 的残留锁挂了近两个月）。
  try {
    const { compactionLockStore } =
      await import('@openliri/context-engine/compaction/CompactionLockStore');
    const swept = compactionLockStore.sweepStale();
    if (swept.removed.length > 0) {
      logger.info('已清理过期压缩锁', { count: swept.removed.length });
    }
  } catch (err) {
    // @ignore-catch — 压缩锁清扫失败不阻塞 DAEMON 常驻
    logger.warn('压缩锁启动清扫失败（非阻塞）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 可选后台会话内核维护：默认关闭，仅显式配置 LIRI_SESSION_MAINTENANCE_INTERVAL_MS 时启动。
  try {
    const { startSessionMaintenanceBootstrap } =
      await import('./bootstrap/sessionMaintenanceBootstrap.js');
    startSessionMaintenanceBootstrap();
  } catch (err) {
    // @ignore-catch — 后台维护启动失败不阻塞 DAEMON 常驻
    logger.warn('会话内核后台维护调度器启动失败（非关键）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // 启动完成汇总（2026-09-29，台账「另案 ⑦」）：DAEMON 下 `launch()` 尾部**永不执行**
  //（本函数末尾 `await new Promise` 永久挂起）⇒ 若不在此产出，「启动完成 / 阶段耗时 /
  // 就绪兜底 / profileReport」在 DAEMON 下永远不会出现。此点即 DAEMON 的"启动完成"时刻
  //（HTTP 与 Cron 均已就绪）。
  // 注：此刻 `T2_dispatch` / `launch_total` 两阶段尚未 end（由 `launch()` 尾部收尾）⇒
  // 汇总中不含这两项，属已知口径差异。
  await reportBootCompletion();

  // 2026-12-25：非阻塞预热跨会话搜索持久化索引（失败不影响常驻/只读路径）
  void (async () => {
    try {
      const { prewarmSessionEventSearchCache } =
        await import('./infrastructure/http/handlers/session-event-search-prewarm.js');
      logger.info('会话事件搜索缓存预热开始');
      const report = await prewarmSessionEventSearchCache();
      logger.info('会话事件搜索缓存预热完成', { ...report });
    } catch (err) {
      // @ignore-catch — 预热属派生缓存旁路，失败不影响会话事实源与常驻
      logger.warn('会话事件搜索缓存预热失败（非关键）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();

  // 永远挂住直到 SIGINT/SIGTERM
  logger.info('DAEMON 模式常驻：等待信号退出（SIGINT/SIGTERM）');
  await new Promise<void>((resolve) => {
    const onSignal = () => {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      resolve();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });
}

/**
 * 启动测试模式
 * @deprecated 启动路径已统一到 ModuleRegistry.bootstrap()。
 * init() 由 bootstrap() 内部调用，此函数仅保留模式分发逻辑。
 */
export async function launchTest(_options: LaunchOptions): Promise<void> {
  logger.info('测试模式启动');
}

/**
 * 健康自检模式（L-12.1，2026-10-09）
 *
 * 用途：发布流水线在**干净环境**对便携包做「解包 → 首启 → 清理」冒烟
 * （`run.sh healthcheck` / `run.bat healthcheck`）。执行到此处时
 * `ModuleRegistry.bootstrap()`（T1_module_init）**已完成**（引导在模式分发之前），
 * 故可证明真实产物「可加载 + 可完成引导」。
 *
 * 与 `test` 模式的区别：`test` 仅打印日志、因残留定时器/句柄**不会退出**（2026-10-09 实测），
 * 不能作为 CI 的确定性信号；本模式打印关键信息后**显式 `process.exit(0)`**。
 */
export function launchHealthcheck(): void {
  console.log('=== Liri healthcheck ===');
  console.log(`version: ${APP_VERSION}`);
  console.log(`platform: ${process.platform}-${process.arch}`);
  console.log(`projectDir: ${readUtilEnv('LIRI_PROJECT_DIR') ?? '(unset)'}`);
  console.log(`home: ${readUtilEnv('LIRI_HOME') ?? '(unset)'}`);
  console.log('bootstrap: ok');
  console.log('LIRI_HEALTHCHECK_OK');
  process.exit(0);
}

/**
 * N-40（2026-09-20）：按「任务分工」解析首选聊天模型（`chat` → `default`）。
 *
 * 背景：档位默认模型原取 `chatModels[0]`，而 `ModelPricingService.getAllPricing()` 是
 * `SELECT * FROM model_registry ORDER BY model_id ASC` —— **modelId 以数字开头的模型会排到
 * 最前**（实测首行为 `246676332` 的私有化模型）⇒ 与任务分工无关的模型被当成 simple/medium
 * 档位默认 ⇒ 动态路由把该 modelId 原样发给其 provider（不认该名字）⇒ 400。
 * 用户回合因前端显式带 model 可绕过，**后端发起的回合（系统续跑等）不指定 model 则必踩**。
 *
 * 配置表存的是 `model_registry.id`（UUID），此处映射回 modelId；同时兼容历史/手工写入的
 * 模型名。取不到返回 null（调用方回退"首个聊天模型"启发式）。
 */
