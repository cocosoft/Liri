#!/usr/bin/env bun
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

// P3（core 独立包）：**必须是第一条 import** —— 靠模块求值的副作用把变体层注入内核，
// 否则后续模块在顶层调用 `feature()` 会触发 CORE_VARIANT_FLAGS_NOT_INITIALIZED 时序守卫。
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
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
// P2（core 独立包）：内核按需加载清单由宿主推送（清单本体是构建期生成物）
import { registerKernelLazyLoaders } from './bootstrap/registerKernelLazyLoaders';
import { initAppStateMachine } from '@openliri/infra/state/app/AppLifecycle';
import {
  isVersionRequest,
  parseMaintenanceCommand,
  runMaintenanceCommand,
} from './cli/maintenanceCommand';
// Q-31 / §9-17（2026-10-23）：`--trust-level` 解析 + 二次确认（外移守 R04-001 行数上限）
import { parseTrustLevelFromArgs } from './cli/trustLevelArgs';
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
// P3（2026-10-20）：`DROP_UI` 编译期裁剪 —— headless 构建剔除 REPL/ink。
// ⚠️ 必须用于**三元 / if 分支**（`bun:bundle` 的 DCE 只清理静态不可达分支里的动态 import）。
import { feature as buildFeature } from 'bun:bundle';
import { execSync } from 'child_process';
import {
  resolveProjectRoot,
  resolveDataDir,
  resolveOutputDir,
  resolveDownloadsDir,
  resolvePyappHome,
  ensureDataDirectories,
  validatePathConsistency,
} from '@openliri/infra/environment';
// P1：首启种子同步（fs 复制）已出内核 ⇒ `@modules/runtimeHost`
import { syncSeedData } from '@openliri/infra/runtimeHost';
import { modelRouter } from '@modules/ai';
import { configManager } from '@openliri/infra/config';
import { serializeOnShutdownSync } from '@modules/context';
import { contextManager } from './context/ContextManager.js';
// AC-7：type-only 导入，信号处理中同步强关 HTTP（零运行时依赖，无循环引用）
import type { LocalHTTPService } from '@modules/infrastructure';
// 端口单一事实来源（默认值 + 生效端口解析），运行时由 LIRI_HTTP_PORT 覆盖
import { resolveHttpPort } from '@openliri/kernel';
// 单实例锁（PID + 实际监听端点）：解析 / 写入 / 端口发布 / 释放集中在此
// 2026-10-20（分发前置）：第二实例据此拿到**运行中实例的实际端口**（动态端口可发现面）
import {
  getInstanceLockPath,
  parseInstanceLock,
  publishInstanceEndpoint,
  releaseInstanceLock,
  writeInstanceLock,
} from '@openliri/infra/runtimeHost';
// 版本号（唯一事实来源 app/package.json）—— 供 healthcheck 模式打印（L-12.1）
import {
  APP_VERSION,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
} from '@openliri/infra/constants';

/**
 * 当前实例的 HTTP 服务引用（AC-7）
 *
 * 信号处理（SIGINT/SIGTERM，注册于 checkSingletonInstance）需要第一时间
 * 同步释放监听端口：卡死在优雅退出链时，"无监听端口"是单实例锁判定
 * "退出中僵尸"的唯一可靠信号（健康实例必有 HTTP LISTENING）。
 * launchREPL 启动 HTTP 成功后赋值。
 */
let activeHttpService: LocalHTTPService | null = null;

import { getLogger, Logger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// 「预期中断」判据（与循环侧 system_aborted 判定同源；见 `isAbortReason` 注释）
import { isAbortReason } from '@modules/query';
// 大文件拆分（spec file-size-debt-partition-plan）：启动前检查/首次引导已外迁至
// `bootstrap/preflight.ts`，此处仅导入复用；`isValidApiKey` 保留对外导出（纯再导出）。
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
export { isValidApiKey } from './bootstrap/preflight.js';
// P0-2（2026-11-14）：退出链有界化 —— 单钩子有上界 + 计时器 unref + 超时汇总；
// 钩子清单（channels / llama / mcp / proactive / 会话 flush）外移到 bootstrap。
import { APP_SHUTDOWN_HOOKS } from './bootstrap/gracefulShutdown.js';
import {
  runShutdownHooks,
  SHUTDOWN_HOOK_TIMEOUT_MS,
} from './bootstrap/shutdownHooks.js';
// 2026-12-03：退出前有界排空在飞回复（dev watch 重启不打断用户会话）
import { waitForStreamsIdle } from './bootstrap/drainStreams.js';
// S0（2026-11-29，`.trae/specs/boot-pipeline-switch-plan.md`）：T1 初始化步骤已外移到
// `bootstrap/*Steps` 命名函数（纯搬运，顺序/失败语义/日志逐行不变）。
import {
  createBootStepContext,
  type BootStepFailure,
} from './bootstrap/bootContext';
import type { BootStepRunner } from './bootstrap/bootStepTypes';
// S4（2026-11-29）：双轨开关 —— `LIRI_BOOT_PIPELINE=1` 时 T1 由启动管道调度
import {
  bootstrapModuleSystem,
  runT1ViaPipeline,
  shouldUseBootPipeline,
} from './bootstrap/bootT1Pipeline';
// S3（2026-11-29）：管道 Phase 7 的模式分发注册表（启动器由本文件提供）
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
} from './bootstrap/prefetchSteps';
const logger = getLogger('main');

/**
 * 启动模式枚举
 */
export enum LaunchMode {
  // D-229：`CLI = 'cli'` 成员已删 —— 全仓无设置点，唯一消费者 `entrypoints/cli.tsx` 已移除。
  REPL = 'repl',
  MCP = 'mcp',
  DAEMON = 'daemon',
  TEST = 'test',
  // L-12.1（2026-10-09）：发布流水线「干净环境冒烟」入口 —— 引导完成后打印并**确定性退出 0**。
  HEALTHCHECK = 'healthcheck',
}

/**
 * 启动选项
 */
export interface LaunchOptions {
  mode: LaunchMode;
  args?: string[];
  debug?: boolean;
  verbose?: boolean;
}

/** 管道上下文 → 启动选项（S3：Phase 7 分发时的入参映射） */
function toLaunchOptions(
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
function registerLaunchModes(): void {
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

function setupWindowsSecurity(): void {
  if (process.platform === 'win32') {
    process.env.NoDefaultCurrentDirectoryInExePath = '1';
    // Windows 终端 UTF-8 编码适配
    // 必须在任何中文输出之前执行，使用 inherit 共享控制台上下文
    try {
      execSync('@chcp 65001 > nul', {
        timeout: 3000,
        stdio: 'inherit',
        shell: 'cmd.exe',
      });
    } catch (err) {
      // 非致命，部分终端可能不支持
    }
    try {
      process.stdout.write('\x1b]0;Liri\x07');
    } catch (err) {
      // 非致命
    }
  }
}

/**
 * 同步等待（Atomics.wait 阻塞事件循环，用于启动期同步流程）
 */
function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 检测指定 PID 是否监听着任意 TCP 端口（仅 Windows）
 *
 * AC-7（2026-08-20）：用于区分"健康服务实例"（REPL/DAEMON 模式必有 HTTP LISTENING）
 * 与"退出中僵尸"（优雅退出流程已关闭 HTTP server 但进程未死透）。
 *
 * @returns true=在监听 / false=无监听 / netstat 执行失败时返回 true（保守视为健康，避免误杀）
 */
function isProcessListeningOnAnyPort(pid: number): boolean {
  if (process.platform !== 'win32') {
    // 非 Windows 平台无可靠同步检测手段，保守视为健康
    return true;
  }
  try {
    const out = execSync('netstat -ano -p tcp', {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });
    const pidRe = new RegExp(`\\s${pid}\\s*$`);
    return out
      .split('\n')
      .some((line) => line.includes('LISTENING') && pidRe.test(line));
  } catch (err) {
    logger.warning('netstat 端口检测失败，保守视为健康实例', {
      pid,
      error: String(err),
    });
    return true;
  }
}

/**
 * 终止退出中的僵尸实例（AC-7）
 *
 * 场景：bun --watch 文件变更重启时，旧进程收到信号后优雅退出链
 * （通道 dispose / flush）可能卡死——HTTP 已关、进程未死。此时新实例
 * 需接管而非退出，否则服务下线。
 *
 * 流程：SIGTERM → 3s 优雅窗口 → 仍存活则 SIGKILL → 2s 确认死亡。
 *
 * @returns true=僵尸已清理可接管 / false=无法终止（调用方应退出）
 */
function terminateZombieInstance(pid: number): boolean {
  const t0 = Date.now();
  logger.warning(
    `检测到疑似僵尸实例 (PID: ${pid}，进程存活但无监听端口，疑似卡在优雅退出流程)，尝试清理后接管`,
    { pid, currentPid: process.pid }
  );
  // 第一步：SIGTERM 优雅终止（健康 CLI/MCP 等无端口实例也会正常退出，属替换语义）
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return true; // 已死亡
  }
  for (let i = 0; i < 15; i++) {
    syncSleep(200);
    try {
      process.kill(pid, 0);
    } catch {
      logger.info(`僵尸实例已通过 SIGTERM 退出 (${Date.now() - t0}ms)`, {
        pid,
      });
      return true;
    }
  }
  // 第二步：SIGKILL 强杀（Windows 上等价 TerminateProcess）
  logger.warning(
    `僵尸实例 SIGTERM 后 ${Date.now() - t0}ms 未退出，升级 SIGKILL`,
    {
      pid,
    }
  );
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return true;
  }
  for (let i = 0; i < 10; i++) {
    syncSleep(200);
    try {
      process.kill(pid, 0);
    } catch {
      logger.warning(
        `僵尸实例已被 SIGKILL 终止 (总耗时 ${Date.now() - t0}ms)`,
        {
          pid,
        }
      );
      return true;
    }
  }
  logger.error(`无法终止僵尸实例 (PID: ${pid})，放弃接管`, {
    pid,
    elapsedMs: Date.now() - t0,
  });
  return false;
}

/**
 * 单实例锁检查（PID 文件锁）
 *
 * 在进程启动时检查是否存在锁文件，若存在且对应进程存活则退出，
 * 防止多实例导致 QQ/Telegram 等通道双回复或数据竞争。
 * 进程正常退出时自动清理锁文件。
 */
function checkSingletonInstance(): void {
  const lockFile = getInstanceLockPath();

  // 确保数据目录存在
  const dataDir = resolveDataDir();
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  // 检查锁文件
  if (existsSync(lockFile)) {
    try {
      const lock = parseInstanceLock(readFileSync(lockFile, 'utf-8'));
      if (lock) {
        const pid = lock.pid;
        // 检查对应进程是否存活（不发送信号，仅探测）
        try {
          process.kill(pid, 0);
          // AC-7（2026-08-20）：存活需区分两种情况——
          // ① 健康实例：有 LISTENING 端口（REPL/DAEMON 的 HTTP 服务）→ 保持原语义退出
          // ② 退出中僵尸：bun --watch 重启时旧进程卡在优雅退出链（锁已删、HTTP 已关、
          //    进程未死）→ 清理僵尸后接管，避免双实例导致 QQ WS 归属错乱、消息静默丢失
          if (isProcessListeningOnAnyPort(pid)) {
            // 动态端口可发现面：锁里带了实际端口就告诉用户该连哪里
            const endpoint =
              lock.port !== undefined
                ? `，端点 http://${lock.host ?? LOCAL_HTTP_HOST}:${lock.port}`
                : '';
            logger.warning(
              `检测到已有健康实例在运行 (PID: ${pid}，端口监听中${endpoint})，当前实例将退出`
            );
            process.exit(1);
          }
          if (!terminateZombieInstance(pid)) {
            logger.warning(
              `已有实例 (PID: ${pid}) 无法终止，当前实例将退出（请手动检查该进程）`
            );
            process.exit(1);
          }
          // 僵尸已清理：持久化痕迹（复用异常退出记录，含僵尸场景标识）后继续启动
          recordAbnormalExit({
            detectedAt: new Date().toISOString(),
            stalePid: pid,
            lastLockedAt: null,
            lastExit: readLastExit(),
          });
          logger.warning(
            `僵尸实例 (PID: ${pid}) 已清理，当前实例 (PID: ${process.pid}) 接管并继续启动`
          );
          // 跳过下方的"进程不存在残留"处理，直接进入写锁阶段
        } catch (err) {
          // 进程不存在 → 锁文件残留。正常退出必然在 exit 事件清理锁文件（cleanup），
          // 残留即上次进程未走正常退出（强杀/崩溃/断电）。
          // #57-3 可观测性：详细结构化日志 + 持久化痕迹（last-abnormal.json），事后可溯源
          const detectedAt = new Date().toISOString();
          let lockStat: {
            mtime: string | null;
            ctime: string | null;
            size: number | null;
          } = {
            mtime: null,
            ctime: null,
            size: null,
          };
          try {
            const s = statSync(lockFile);
            lockStat = {
              mtime: s.mtime.toISOString(),
              ctime: s.ctime.toISOString(),
              size: s.size,
            };
          } catch {
            /* stat 失败不阻断启动 */
          }
          const lastExit = readLastExit();
          recordAbnormalExit({
            detectedAt,
            stalePid: pid,
            lastLockedAt: lockStat.mtime,
            lastExit,
          });
          logger.warning(
            `上次进程异常退出（锁文件残留，未走正常退出清理）：PID ${pid}` +
              (lockStat.mtime ? `，最后活动 ${lockStat.mtime}` : '') +
              (lastExit
                ? `；最近退出记录 reason=${lastExit.reason} code=${lastExit.code} at=${lastExit.exitAt}`
                : '；无 last-exit.json（强杀/断电，未触发任何退出事件）') +
              `。已记录到 last-abnormal.json，当前实例将覆盖并继续启动`,
            {
              // 详细上下文：锁文件状态 / 退出记录 / 运行环境
              lockFile,
              stalePid: pid,
              lockMtime: lockStat.mtime,
              lockCtime: lockStat.ctime,
              lockSize: lockStat.size,
              lastExit: lastExit ?? null,
              detectedAt,
              currentPid: process.pid,
              uptimeMs: Math.round(process.uptime() * 1000),
              dataDir,
              abnormalRecordPath: join(dataDir, 'last-abnormal.json'),
            }
          );
        }
      }
    } catch (err) {
      // 锁文件内容异常，忽略并覆盖（记录文件状态与内容摘要便于排查）
      let lockStat: { mtime: string | null; size: number | null } = {
        mtime: null,
        size: null,
      };
      try {
        const s = statSync(lockFile);
        lockStat = { mtime: s.mtime.toISOString(), size: s.size };
      } catch {
        /* stat 失败不阻断启动 */
      }
      let rawPreview: string | null = null;
      try {
        rawPreview = readFileSync(lockFile, 'utf-8').slice(0, 100);
      } catch {
        /* 读取失败不阻断 */
      }
      logger.warning('锁文件内容异常，将覆盖', {
        lockFile,
        lockMtime: lockStat.mtime,
        lockSize: lockStat.size,
        rawPreview: rawPreview ?? null,
        detectedAt: new Date().toISOString(),
        currentPid: process.pid,
      });
    }
  }

  // 写入当前 PID（v1 JSON；**实际端口**在 HTTP 绑定成功后由 publishInstanceEndpoint 补写）
  writeInstanceLock({ pid: process.pid });

  // 注册进程退出清理
  const cleanup = () => {
    // 释放锁（仅当确实由当前 PID 持有；解析/存在性判断统一在 core/instanceLock）
    releaseInstanceLock();
    // BUG-12 fix: 销毁 ContextManager（清空缓存 + engine KV + 上下文）
    try {
      contextManager.destroy();
    } catch (err) {
      // destroy 失败不阻塞退出
    }
  };

  process.on('exit', () => {
    cleanup();
    // Phase 2.7: 同步持久化 ContextStore（exit 事件不支持 async）
    serializeOnShutdownSync();
    // 同步 exit 事件不支持 async，fire-and-forget flush
    // @ignore-catch — 同步exit事件不支持async，日志flush fire-and-forget
    flush().catch(() => {});
  });
  /**
   * 优雅关闭序列 —— `SIGINT` / `SIGTERM` / `POST /v1/system/shutdown` 共用同一份实现。
   *
   * AC-7（2026-08-20）：不在关闭序列中提前执行 cleanup（删锁）。
   * 若优雅退出链（通道 dispose/flush）卡死，锁已删而进程未死 →
   * 新实例无法检测到旧实例 → 双实例并存（QQ WS 归属错乱、消息丢失）。
   * 删锁统一延迟到 process.exit 触发的 'exit' 事件（必然同步执行）；
   * 卡死时锁保留，供新实例按僵尸流程检测并接管。
   * 同步强关 HTTP：立即释放端口（新实例可绑定）+"无监听端口"成为
   * 退出中僵尸的可靠信号（closeAllConnections 防 keep-alive 拖住）。
   */
  /** 上一次信号是否已进入关闭流程（第二次信号 ⇒ 放弃排空，立即退出） */
  let shutdownStarted = false;

  /**
   * 2026-12-03：有界排空在飞回复。
   *
   * 只读探针（`hasActiveStreams`），探针失败视为"不忙"；动态导入 CoreAPI，
   * 避免退出链把运行时静态拉进启动图。上界 `SHUTDOWN_DRAIN_TIMEOUT_MS`
   * （`LIRI_SHUTDOWN_DRAIN_MS`，0 = 关闭排空）。
   */
  const drainActiveStreams = async (): Promise<void> => {
    if (!(SHUTDOWN_DRAIN_TIMEOUT_MS > 0)) return;
    let probe: (() => boolean) | null = null;
    try {
      const { getCoreAPI } = await import('./runtime/api/CoreAPIImpl.js');
      probe = () => {
        try {
          return getCoreAPI().getChatManager().hasActiveStreams();
        } catch {
          return false;
        }
      };
    } catch {
      // CoreAPI 未就绪（CLI / 测试 / 早期退出）⇒ 无在飞回复可排空
      return;
    }
    if (!probe()) return;
    logger.info('优雅关闭：等待在飞回复完成', {
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    });
    const outcome = await waitForStreamsIdle(probe, {
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    });
    if (outcome === 'settled') {
      logger.info('优雅关闭：在飞回复已完成');
    } else if (outcome === 'timeout') {
      logger.warning('优雅关闭：排空超时，继续退出', {
        timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
      });
    }
  };

  const runGracefulShutdown = () => {
    // 重复信号：不再排空，立即收口（端口先释放；锁仍留给 exit 事件）
    if (shutdownStarted) {
      logger.warning('重复关闭信号：跳过排空，立即退出');
      activeHttpService?.forceCloseSync();
      void flush().finally(() => process.exit(0));
      return;
    }
    shutdownStarted = true;

    // P0-2（2026-11-14）：每条钩子有执行上界（超时记为一条超时并继续），计时器 unref ——
    // 任一清理钩子卡死不再让进程无限挂起；超时/失败在结算后统一点名告警。
    // 钩子清单（channels / llama / mcp / proactive / 会话 flush）已外移到 bootstrap。
    void (async () => {
      // 0) 有界排空：让在飞回复先完成（dev watch 重启不打断用户会话）。
      //    排空期间**不关闭 HTTP** —— 否则 SSE 先断，排空没有意义。
      await drainActiveStreams();
      // 1) 关闭链（端口此时才释放）
      activeHttpService?.forceCloseSync();
      const { timedOut, failed } = await runShutdownHooks(APP_SHUTDOWN_HOOKS);
      if (timedOut.length > 0) {
        logger.warning(`shutdown timeout: [${timedOut.join(', ')}]`, {
          timeoutMs: SHUTDOWN_HOOK_TIMEOUT_MS,
          timedOut,
        });
      }
      if (failed.length > 0) {
        logger.warning(`shutdown hook failed: [${failed.join(', ')}]`, {
          failed,
        });
      }
      await flush().catch(() => {});
      process.exit(0);
    })();
  };

  // 2026-11-12：HTTP 入口复用同一条关闭链 —— Windows 上结束进程不投递信号，
  // 没有该端口就只能硬杀（下次启动把有活动的会话标 failed_stale）。
  registerShutdownRequester(runGracefulShutdown);
  process.on('SIGINT', runGracefulShutdown);
  process.on('SIGTERM', runGracefulShutdown);
}

/**
 * 启动后异步展示精简版健康报告
 * 不阻塞 REPL 启动，仅作为信息提示
 */
async function displayStartupHealthReport(): Promise<void> {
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
async function initializeMediaModule(): Promise<void> {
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

async function launchREPL(options: LaunchOptions): Promise<void> {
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
  const httpHost = process.env.LIRI_HTTP_HOST?.trim() || LOCAL_HTTP_HOST;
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
    activeHttpService = httpService;
    process.env.LIRI_HTTP_STARTED = '1';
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
function parseModelFromArgs(args?: string[]): string | undefined {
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
async function launchMCPServer(options: LaunchOptions): Promise<void> {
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
async function reportBootCompletion(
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
async function launchDaemon(options: LaunchOptions): Promise<void> {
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
  const httpHost = process.env.LIRI_HTTP_HOST?.trim() || LOCAL_HTTP_HOST;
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
    activeHttpService = httpService;
    process.env.LIRI_HTTP_STARTED = '1';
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
async function launchTest(_options: LaunchOptions): Promise<void> {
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
function launchHealthcheck(): void {
  console.log('=== Liri healthcheck ===');
  console.log(`version: ${APP_VERSION}`);
  console.log(`platform: ${process.platform}-${process.arch}`);
  console.log(`projectDir: ${process.env.LIRI_PROJECT_DIR ?? '(unset)'}`);
  console.log(`home: ${process.env.LIRI_HOME ?? '(unset)'}`);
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
async function resolveTaskConfiguredChatModel<
  T extends { id: string; modelId: string },
>(allModels: T[]): Promise<T | null> {
  try {
    const { appModelConfigService } = await import('@modules/ai');
    await appModelConfigService.initialize();
    for (const appType of ['chat', 'default']) {
      const configured = await appModelConfigService.getModel(appType);
      if (!configured) continue;
      const hit =
        allModels.find((m) => m.id === configured) ??
        allModels.find((m) => m.modelId === configured);
      if (hit) return hit;
    }
  } catch {
    // @ignore-catch 任务分工读取失败不阻断启动 → 调用方回退首行启发式
  }
  return null;
}

/**
 * 从 DB model_registry 查询已启用聊天模型，为 SmartRouter tiers 提供默认值。
 * 仅在用户未手动配置 tiers（config.models.router.tiers 为空）时起作用。
 *
 * 分类逻辑：
 * - simple / medium: 「任务分工」配置的 chat（→ default）模型；取不到才回退"首个启用的通用聊天模型"
 *   （N-40：原直接取首个，受 `ORDER BY model_id` 影响，数字开头的 modelId 会被误选）
 * - complex / reasoning: 优先选含 reasoning capability 或名称含 reasoner/pro 的模型
 * - 排除非聊天模型（image_generation, embedding, tts 等）
 * - DB 查询失败或无可选模型时返回空（SmartRouter 走 fallback 链）
 */
async function resolveDefaultTiersFromDb(): Promise<
  Record<string, { model: string; providerHint: string }>
> {
  const emptyTiers = {
    simple: { model: '', providerHint: '' },
    medium: { model: '', providerHint: '' },
    complex: { model: '', providerHint: '' },
    reasoning: { model: '', providerHint: '' },
  };

  try {
    const { modelPricingService } = await import('@modules/ai');
    await modelPricingService.initialize();
    const allModels = await modelPricingService.getAllPricing();
    const enabled = allModels.filter((m) => m.enabled && m.modelId);
    if (enabled.length === 0) return emptyTiers;

    // 排除非聊天能力模型
    const nonChatCaps = [
      'image_generation',
      'video_generation',
      'embedding',
      'text_to_speech',
      'speech_recognition',
      'reranking',
      'moderation',
      'image_editing',
    ];
    const chatModels = enabled
      .filter((m) => m.enabled && m.modelId)
      .filter((m) => {
        // 排除无能力声明的残留模型（capabilities=[]，无法确定用途，
        // 曾被误选为 SmartRouter 档位导致决策异常）
        if (!m.capabilities || m.capabilities.length === 0) return false;
        if (m.capabilities.some((c) => nonChatCaps.includes(c))) return false;
        return true;
      });
    if (chatModels.length === 0) return emptyTiers;

    // 推理模型：capabilities 含 thinking/extended_thinking 或名称含 reasoner/reasoning/pro
    const reasoningModels = chatModels.filter(
      (m) =>
        m.capabilities?.includes('thinking') ||
        m.capabilities?.includes('extended_thinking') ||
        m.modelId.toLowerCase().includes('reasoner') ||
        m.modelId.toLowerCase().includes('reasoning') ||
        /-pro$/i.test(m.modelId)
    );

    // N-40：优先按「任务分工」取默认档位模型（统一决策、数出同源）；
    // 取不到才回退"首个聊天模型"启发式（该启发式受 ORDER BY model_id 影响，顺序不稳定）
    const baseModel =
      (await resolveTaskConfiguredChatModel(enabled)) ?? chatModels[0];
    const defaultModel = baseModel.modelId;
    const providerHint = baseModel.providerId || '';
    const reasoningModel =
      reasoningModels.length > 0 ? reasoningModels[0].modelId : defaultModel;

    logger.info('SmartRouter tiers 已从 DB 填充', {
      simple: defaultModel,
      medium: defaultModel,
      complex: reasoningModel,
      reasoning: reasoningModel,
    });

    return {
      simple: { model: defaultModel, providerHint },
      medium: { model: defaultModel, providerHint },
      complex: { model: reasoningModel, providerHint },
      reasoning: { model: reasoningModel, providerHint },
    };
  } catch (err) {
    logger.debug('从 DB 填充 tiers 失败，使用空默认值', {
      error: (err as Error).message,
    });
    return emptyTiers;
  }
}

/**
 * 统一应用启动入口
 *
 * 根据指定的启动模式，执行环境检测、配置加载、模块系统初始化，
 * 然后分发到对应的模式处理器。
 *
 * 启动阶段分为：
 *   T0: 并行预读取（不阻塞模块初始化）
 *   T1: 模块系统初始化（仅 CRITICAL 模块，DEFERRED 模块延迟加载）
 *   T2: 模式分发 + 后台延迟加载
 */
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
export async function main(): Promise<void> {
  // 先解析 --project-dir 参数，确保路径解析在所有模块加载前生效
  const argv = [...process.argv];
  let projectDir: string | undefined;
  const filteredArgv: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--project-dir' && i + 1 < argv.length) {
      projectDir = argv[i + 1];
      i++; // 跳过值
    } else if (argv[i].startsWith('--project-dir=')) {
      projectDir = argv[i].split('=')[1];
    } else {
      filteredArgv.push(argv[i]);
    }
  }
  // 版本查询快速路径（`liri --version` / `-v` / `version`）：不启动 HTTP / REPL / 通道
  if (isVersionRequest(filteredArgv)) {
    console.log(`Liri v${APP_VERSION}`);
    // 编译产物 / 静态导入链可能留有句柄 ⇒ 显式退出，避免 `--version` 挂起
    process.exit(0);
  }

  if (projectDir) {
    process.env.LIRI_PROJECT_DIR = projectDir;
  }

  // 统一工作目录到项目根路径
  // 避免 tools（Bash/Glob/Grep 等）使用 process.cwd() 时指向 app/ 子目录
  process.chdir(resolveProjectRoot());

  // 设置 AI 生成文件的专用输出目录
  // AI 通过 Bash/write_to_file 等工具生成的文件应写到此目录
  process.env.OUTPUT_DIR = resolveOutputDir();

  // 设置 AI 下载材料的存放目录
  // AI 的 WebFetch/WebSearch 等工具下载的文件应存到此目录
  process.env.DOWNLOADS_DIR = resolveDownloadsDir();

  // 确保所有依赖路径的目录结构存在
  ensureDataDirectories();

  // 首启种子数据同步（幂等）：把打包内种子模板落到用户数据目录
  syncSeedData();

  // 维护类子命令（`liri prompt …`）：轻量分发，不进入 REPL / 不启动 HTTP 与通道
  const maintenance = parseMaintenanceCommand(filteredArgv);
  if (maintenance) {
    process.exit(await runMaintenanceCommand(maintenance));
  }

  let mode: LaunchMode;
  let args: string[];

  if (filteredArgv.length > 0 && !filteredArgv[0].startsWith('--')) {
    mode = (filteredArgv[0] as LaunchMode) || LaunchMode.REPL;
    args = filteredArgv.slice(1);
  } else if (filteredArgv.includes('--healthcheck')) {
    // 旗标形式等价于 `healthcheck` 子命令（发布流水线干净环境冒烟用，L-12.1）
    mode = LaunchMode.HEALTHCHECK;
    args = [...filteredArgv];
  } else {
    mode = LaunchMode.REPL;
    args = [...filteredArgv];
  }

  // 默认使用legacy REPL，避免ink TUI的问题
  if (!args.includes('--legacy-repl') && !args.includes('--no-legacy-repl')) {
    args.push('--legacy-repl');
  }

  // 灰度回退已移除：--use-legacy-module-system 标志不再支持
  if (args.includes('--use-legacy-module-system')) {
    console.error('[ERROR] V1 旧版模块系统已移除，请使用默认 V2 路径启动。');
    process.exit(1);
  }

  await launch({ mode, args });
}

if (import.meta.main) {
  main();
}
