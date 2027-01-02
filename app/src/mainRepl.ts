/**
 * main REPL 启动流程（P3-3 #1824/#1829 自 main.ts 抽出）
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
import { parseTrustLevelFromArgs } from './cli/trustLevelArgs';
import { feature as buildFeature } from 'bun:bundle';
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
import { LaunchOptions } from './mainRuntimeGuard';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('main');

export async function displayStartupHealthReport(): Promise<void> {
  try {
    const { systemHealthChecker, formatHealthReport } =
      await import('@openliri/infra/diagnostics/SystemHealthChecker');
    const report = await systemHealthChecker.performFullCheck();
    console.log(formatHealthReport(report));
  } catch (err) {
    // 健康报告展示失败不影响主流程
  }
}

// 2026-10-02 D-229：`setCliMain` / `_cliMain` / `launchCLI`（连同下方 `LaunchMode.CLI` 分支）**已删除** ——
// 唯一调用方 `entrypoints/cli.tsx` 经取证为**死代码**（`LaunchMode.CLI` 全仓无设置点 ⇒ `launchCLI` 不可达；
// 该文件零导入、两个导出零消费者、直跑挂起），已连同 `entrypoints/cliArgs.ts` 一并移除。
// 未识别/未知模式仍由下方 `switch` 的 `default` 回落 REPL。

/**
 * 启动 REPL 模式
 * @deprecated 启动路径已统一到 ModuleRegistry.bootstrap()。
 * init() 由 bootstrap() 内部调用，此函数仅保留模式分发逻辑。
 */
/**
 * 注册媒体工具（16 个）—— REPL / HTTP-only / DAEMON 三条启动路径**共用**。
 *
 * 2026-12-13（方案C）：此前只在 `launchREPL` 末尾调用，导致
 * ① `--http-only`（在它之前 return）与 ② DAEMON（根本不经过 launchREPL）
 * 两条路径里 `media_*` 全部未注册 —— 真机实证 `tool_search select:media_pdf_extract`
 * 回 `not_registered`，模型只能退回 bash 手写脚本读 PDF。
 *
 * 失败不阻塞启动（媒体能力缺失 ≠ 应用不可用），但必须留错误日志。
 */
export async function initializeMediaModule(): Promise<void> {
  try {
    // A6-4-4 batch8：media 生命周期已迁入统一 ModuleDefinition + PluginHost 端口；
    // 这里只触发模块初始化（与 deferred 调度并发安全由 ModuleInitializer 状态机保证）。
    const { moduleInitializer } = await import('@modules/modules');
    await moduleInitializer.lazyInitializeModule('media');
    logger.info('Media 模块工具注册完成');
  } catch (err) {
    logger.error('Media 模块初始化失败', { error: String(err) });
  }
}

export async function launchREPL(options: LaunchOptions): Promise<void> {
  // 初始化 ModelRouter 从 DB 加载任务分工
  await modelRouter.initFromDb();

  // 解析 --model 参数并设为全局模型
  const modelArg = parseModelFromArgs(options.args);
  if (modelArg) {
    // 将模型名转换为 UUID 存储，保持 DB 一致性
    try {
      const { modelPricingService } =
        await import('./ai/models/ModelPricingService');
      await modelPricingService.initialize();
      const record = await modelPricingService.getPricing(modelArg);
      const modelId = record?.id || modelArg;
      await modelRouter.setCurrentModel(modelId);
      if (record?.id) {
        logger.info(`CLI --model ${modelArg} → UUID ${record.id}`);
      }
    } catch (err) {
      await modelRouter.setCurrentModel(modelArg);
    }
  }

  // HTTP 端口：CLI --http-port > env LIRI_HTTP_PORT > 默认 18990；**未显式指定**时
  // 允许被占用则顺延（显式指定如 Tauri 桌面壳则不得漂移）。解析与顺延统一在
  // `startLaunchHTTPServer` 里做（2026-10-20 分发前置）。
  // 监听地址：默认 127.0.0.1（本地/桌面场景），Docker 部署设置 LIRI_HTTP_HOST=0.0.0.0
  const httpHost = readUtilEnv('LIRI_HTTP_HOST')?.trim() || LOCAL_HTTP_HOST;
  // ⚠️ 这里**不得**预写 `LIRI_HTTP_PORT`：端口意图（能否顺延）要在
  // `startLaunchHTTPServer` 里按"用户是否显式指定"判定，预写会把默认值伪装成
  // 显式指定、导致端口被占时拒绝顺延（2026-10-20 实测踩中）。实际端口由该函数回写。
  let httpPort = resolveHttpPort();
  const useLegacyRepl = options.args?.includes('--legacy-repl') || false;
  // P3（2026-10-20）：`DROP_UI` 构建（headless）强制走 http-only 分支 —— 不进入 REPL，
  // 也就不会加载 ink；与 `--http-only` 共用同一条"起 HTTP + 等信号"的实现。
  // ⚠️ `bun:bundle` 的 `feature()` **只能**直接作 if/三元条件（不可作 `||` 操作数）。
  let httpOnly = options.args?.includes('--http-only') || false;
  if (buildFeature('DROP_UI')) {
    httpOnly = true;
  }

  // 解析 --trust-level 参数（场景选择联动）
  const trustLevelArg = parseTrustLevelFromArgs(options.args);

  // 启动 HTTP 服务先于首次运行引导，使前端在终端阻塞时也能连接
  // 从独立 http-server 模块导入，避免与 repl.ts 的静态 import 链形成循环依赖
  const { startHTTPServer, startLaunchHTTPServer } =
    await import('./entrypoints/http-server');
  let httpService: Awaited<ReturnType<typeof startHTTPServer>> | null = null;
  try {
    const started = await startLaunchHTTPServer(options.args, httpHost);
    httpService = started.service;
    httpPort = started.port;
    // 实际端口写进实例锁 ⇒ 第二实例 / 客户端据此发现
    publishInstanceEndpoint(httpPort, httpHost);
    if (started.shifted) {
      logger.warning(
        `首选端口被占用，HTTP 已顺延到 ${httpPort}（已写入实例锁 http://${httpHost}:${httpPort}）`
      );
    }
    // AC-7：暴露给信号处理（同步强关端口，见 forceCloseSync 注释）
    setActiveHttpService(httpService);
    configManager.setEnv('LIRI_HTTP_STARTED', '1');
    logger.info(`HTTP 服务已启动: http://${httpHost}:${httpPort}`);
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e);
    logger.error('HTTP 服务启动失败，前端将无法连接', {
      error: errMsg,
      stack: e instanceof Error ? e.stack : undefined,
    });
    console.error(`\n[ERROR] HTTP 服务启动失败 (端口 ${httpPort}): ${errMsg}`);
    console.error('请检查:');
    console.error(`  1. 端口是否被占用: netstat -ano | findstr :${httpPort}`);
    console.error(`  2. 数据库路径是否可写: ${resolveDataDir()}`);
    console.error('  3. app/.env 文件是否存在且配置正确\n');
  }

  // 初始化 Media 模块（注册 15 个媒体工具）。**必须在 `httpOnly` 分支之前**，
  // 否则 HTTP-only 进程里 `media_*` 全部未注册（见 initializeMediaModule 注释）。
  await initializeMediaModule();

  // --http-only 模式：仅启动 HTTP 服务，不进入 REPL（`DROP_UI` 构建也走这里）
  if (httpOnly) {
    logger.info('HTTP-only 模式，HTTP 服务已在运行，等待信号退出');
    const { markHttpReady, holdUntilShutdownSignal } =
      await import('./entrypoints/httpOnlyHold');
    if (httpService) await markHttpReady();
    // 多租户 P3：服务端 / headless 托管**各租户自己的**通道实例
    //（部署级通道保持既有行为：headless 不连接）
    const { startTenantChannelsForHeadless } =
      await import('./entrypoints/tenantChannels');
    await startTenantChannelsForHeadless();
    await holdUntilShutdownSignal();
    return;
  }

  await checkFirstRunAndOnboard();

  // 启动后异步展示健康报告（延迟执行，不阻塞 REPL 启动）
  displayStartupHealthReport();

  // REPL 启动前，初始化通道持久化并后台连接（与 DAEMON 共用 `startChannelRuntime`）
  const { startChannelRuntime } = await import('./entrypoints/channelRuntime');
  await startChannelRuntime();

  // P3（2026-10-20）：`DROP_UI` 时该 import 被编译期整体剔除（headless 产物不含 REPL/ink）。
  // 上面的 httpOnly 分支已 `return`，此处置 `null` 仅为类型完备 + 防御（构建折叠后不可达）。
  const replModule = buildFeature('DROP_UI')
    ? null
    : await import('./entrypoints/repl');
  if (!replModule) {
    logger.info('headless 构建：REPL/ink 已在编译期剔除，HTTP 服务继续运行');
    return;
  }
  const { launchRepl } = replModule;
  await launchRepl({
    httpPort,
    useLegacyRepl,
    preStartedHttp: httpService as
      | import('./entrypoints/http-server').LocalHTTPService
      | undefined,
    trustLevel: trustLevelArg,
  });
}

/**
 * 从命令行参数中解析 --model 值
 */
export function parseModelFromArgs(args?: string[]): string | undefined {
  if (!args) return undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--model' && i + 1 < args.length) {
      return args[i + 1];
    }
    if (args[i].startsWith('--model=')) {
      return args[i].split('=')[1];
    }
  }

  return undefined;
}

/**
 * 启动 MCP 服务器模式
 * @deprecated 启动路径已统一到 ModuleRegistry.bootstrap()。
 * init() 由 bootstrap() 内部调用，此函数仅保留模式分发逻辑。
 */
