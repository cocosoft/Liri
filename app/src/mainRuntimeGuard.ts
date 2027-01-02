/**
 * main 启动运行时守卫与窗口/单实例辅助 + LaunchOptions（P3-3 #1824/#1829 自 main.ts 抽出）
 */
import './bootstrap/initVariantFlags';
import type { LocalHTTPService } from '@modules/infrastructure';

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
import {
  startMdmPrefetch,
  // 2026-11-12：HTTP 优雅关闭入口的宿主侧接线（`POST /v1/system/shutdown`）
  registerShutdownRequester,
} from '@modules/infrastructure';
import {
  installExitRecorder,
  logStartupContext,
  readLastAbnormalExit,
  readLastExit,
  recordAbnormalExit,
  recordExit,
  resolveTriggerSource,
} from '@openliri/infra/runtimeHost';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import { configManager } from '@openliri/infra/config';
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
} from 'fs';
import { join } from 'path';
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
import { serializeOnShutdownSync } from '@modules/context';
import { contextManager } from './context/ContextManager.js';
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
import { APP_SHUTDOWN_HOOKS } from './bootstrap/gracefulShutdown.js';
import {
  runShutdownHooks,
  SHUTDOWN_HOOK_TIMEOUT_MS,
} from './bootstrap/shutdownHooks.js';
import { drainActiveStreamsForShutdown } from './bootstrap/drainStreams.js';

import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('main');

export enum LaunchMode {
  // D-229：`CLI = 'cli'` 成员已删 —— 全仓无设置点，唯一消费者 `entrypoints/cli.tsx` 已移除。
  REPL = 'repl',
  MCP = 'mcp',
  DAEMON = 'daemon',
  TEST = 'test',
  // L-12.1（2026-10-09）：发布流水线「干净环境冒烟」入口 —— 引导完成后打印并**确定性退出 0**。
  HEALTHCHECK = 'healthcheck',
}

let activeHttpService: LocalHTTPService | null = null;

export function setActiveHttpService(service: LocalHTTPService | null): void {
  activeHttpService = service;
}

export interface LaunchOptions {
  mode: LaunchMode;
  args?: string[];
  debug?: boolean;
  verbose?: boolean;
}

/** 管道上下文 → 启动选项（S3：Phase 7 分发时的入参映射） */

export function setupWindowsSecurity(): void {
  if (process.platform === 'win32') {
    configManager.setEnv('NoDefaultCurrentDirectoryInExePath', '1');
    // Windows 终端 UTF-8 编码适配
    // 必须在任何中文输出之前执行，使用 inherit 共享控制台上下文
    try {
      execSync('@chcp 65001 > nul', {
        timeout: 3000,
        stdio: 'inherit',
        shell: 'cmd.exe',
      });
    } catch (err) {
      // @ignore-catch — 非致命：部分终端不支持 chcp / UTF-8 设置
    }
    try {
      process.stdout.write('\x1b]0;Liri\x07');
    } catch (err) {
      // @ignore-catch — 终端标题写入失败不影响运行
    }
  }
}

/**
 * 同步等待（Atomics.wait 阻塞事件循环，用于启动期同步流程）
 */
export function syncSleep(ms: number): void {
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
export function isProcessListeningOnAnyPort(pid: number): boolean {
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
export function terminateZombieInstance(pid: number): boolean {
  const t0 = Date.now();
  logger.warning(
    `检测到疑似僵尸实例 (PID: ${pid}，进程存活但无监听端口，疑似卡在优雅退出流程)，尝试清理后接管`,
    { pid, currentPid: process.pid }
  );
  // 第一步：SIGTERM 优雅终止（健康 CLI/MCP 等无端口实例也会正常退出，属替换语义）
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // @ignore-catch — kill 失败说明目标进程已不存在（已死亡）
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
    // @ignore-catch — kill 失败说明目标进程已不存在（已死亡）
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
export function checkSingletonInstance(): void {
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
            triggerSource: resolveTriggerSource(),
            parentPid: process.ppid,
            startupArgv: process.argv.slice(0, 6),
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
            /* @ignore-catch — 锁文件 stat 失败不阻断启动（仅用于诊断元数据） */
          }
          const lastExit = readLastExit();
          recordAbnormalExit({
            detectedAt,
            stalePid: pid,
            lastLockedAt: lockStat.mtime,
            lastExit,
            triggerSource: resolveTriggerSource(),
            parentPid: process.ppid,
            startupArgv: process.argv.slice(0, 6),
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
        /* @ignore-catch — 锁文件 stat 失败不阻断启动（仅用于诊断元数据） */
      }
      let rawPreview: string | null = null;
      try {
        rawPreview = readFileSync(lockFile, 'utf-8').slice(0, 100);
      } catch {
        /* @ignore-catch — 锁文件读取失败不阻断启动（仅用于异常诊断摘要） */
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
  // #2784/#2913：启动生命周期归因——pid/parentPid/触发源/参数 + 上次退出摘要
  const startupSource = resolveTriggerSource();
  const lastExitSummary = readLastExit();
  const lastAbnormalSummary = readLastAbnormalExit();
  logger.info('实例锁已获取（daemon 启动）', {
    pid: process.pid,
    parentPid: process.ppid,
    triggerSource: startupSource,
    startupArgv: process.argv.slice(0, 6),
    lockFile,
    startedAt: new Date().toISOString(),
    lastExit: lastExitSummary
      ? {
          pid: lastExitSummary.pid,
          reason: lastExitSummary.reason,
          code: lastExitSummary.code,
          exitAt: lastExitSummary.exitAt,
          triggerSource: lastExitSummary.triggerSource,
          message: lastExitSummary.message,
        }
      : null,
    lastAbnormal: lastAbnormalSummary
      ? {
          stalePid: lastAbnormalSummary.stalePid,
          detectedAt: lastAbnormalSummary.detectedAt,
          lastLockedAt: lastAbnormalSummary.lastLockedAt,
          triggerSource: lastAbnormalSummary.triggerSource,
        }
      : null,
  });

  // 注册进程退出清理
  const cleanup = () => {
    // 释放锁（仅当确实由当前 PID 持有；解析/存在性判断统一在 core/instanceLock）
    releaseInstanceLock();
    // BUG-12 fix: 销毁 ContextManager（清空缓存 + engine KV + 上下文）
    try {
      contextManager.destroy();
    } catch (err) {
      // @ignore-catch — destroy 失败不阻塞进程退出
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
    let hasActiveStreams: (() => boolean) | null = null;
    let abortAllActiveStreams: ((reason?: 'daemon_restart') => number) | null =
      null;
    let saveCheckpoints: (() => Promise<void>) | null = null;
    try {
      const { getCoreAPI } = await import('./runtime/api/CoreAPIImpl.js');
      hasActiveStreams = () => {
        try {
          return getCoreAPI().getChatManager().hasActiveStreams();
        } catch {
          // @ignore-catch — 只读探针失败按“无在飞流”处理，不阻断退出
          return false;
        }
      };
      abortAllActiveStreams = (reason = 'daemon_restart') => {
        try {
          const cm = getCoreAPI().getChatManager();
          return typeof cm.abortAllActiveStreams === 'function'
            ? cm.abortAllActiveStreams(reason)
            : 0;
        } catch {
          // @ignore-catch — 只读探针失败按 0 条中止处理，不阻断退出
          return 0;
        }
      };
      saveCheckpoints = async () => {
        try {
          const cm = getCoreAPI().getChatManager();
          const ids =
            typeof cm.getActiveStreamSessionIds === 'function'
              ? cm.getActiveStreamSessionIds()
              : [];
          for (const sid of ids) {
            if (typeof cm.createCheckpoint === 'function') {
              await cm.createCheckpoint(sid, `abort_${Date.now()}`, {
                abortRecovery: true,
              });
            }
          }
        } catch (err) {
          logger.warning('优雅关闭：保存在飞检查点失败（继续退出）', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
    } catch {
      // @ignore-catch — CoreAPI 未就绪（CLI / 测试 / 早期退出）⇒ 无在飞回复可排空
      return;
    }
    if (!hasActiveStreams || !hasActiveStreams()) return;
    logger.info('优雅关闭：等待在飞回复完成', {
      timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
    });
    const result = await drainActiveStreamsForShutdown(
      {
        hasActiveStreams: () => hasActiveStreams!(),
        ...(saveCheckpoints
          ? { saveCheckpoints: () => saveCheckpoints!() }
          : {}),
        abortAllActiveStreams: (reason) =>
          abortAllActiveStreams!(reason ?? 'daemon_restart'),
      },
      {
        timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        abortSettleTimeoutMs: Math.min(5000, SHUTDOWN_DRAIN_TIMEOUT_MS),
      }
    );
    if (result.outcome === 'settled') {
      logger.info('优雅关闭：在飞回复已完成');
    } else if (result.outcome === 'timeout') {
      logger.warning('优雅关闭：排空超时，已中止残留流后继续退出', {
        timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        abortedStreams: result.aborted,
        settledAfterAbort: result.settledAfterAbort === true,
        abortReason: result.abortReason,
        checkpointed: result.checkpointed === true,
      });
    }
  };

  const runGracefulShutdown = (reason = 'shutdown') => {
    // 重复信号：不再排空，立即收口（端口先释放；锁仍留给 exit 事件）
    if (shutdownStarted) {
      logger.warning('重复关闭信号：跳过排空，立即退出', {
        reason,
        pid: process.pid,
        parentPid: process.ppid,
      });
      activeHttpService?.forceCloseSync();
      recordExit('graceful', 0, `${reason}:repeat`);
      void flush().finally(() => process.exit(0));
      return;
    }
    shutdownStarted = true;
    logger.info('开始优雅关闭', {
      reason,
      pid: process.pid,
      parentPid: process.ppid,
    });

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
      // #2784：显式写退出记录（HTTP shutdown / Windows 无信号场景 beforeExit 不触发）
      recordExit('graceful', 0, reason);
      process.exit(0);
    })();
  };

  // 2026-11-12：HTTP 入口复用同一条关闭链 —— Windows 上结束进程不投递信号，
  // 没有该端口就只能硬杀（下次启动把有活动的会话标 failed_stale）。
  registerShutdownRequester(() => runGracefulShutdown('http_shutdown'));
  process.on('SIGINT', () => runGracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => runGracefulShutdown('SIGTERM'));
}

/**
 * 启动后异步展示精简版健康报告
 * 不阻塞 REPL 启动，仅作为信息提示
 */
