/**
 * 会话内核可选后台维护调度器（默认不自动启动）。
 *
 * 复用现有 compression/recovery 的 lease/atomic/journal 实现；调度器只负责人选编排、
 * 统计与四类日志，不绕过独占写租约。活跃 writer 存在时记录 skip，不视为失败。
 */
import { JsonlSessionPersistence } from "./JsonlSessionPersistence";
import {
  compressKernelSessionLog,
  type CompressKernelSessionLogOptions,
  type CompressKernelSessionLogResult,
} from "./SessionLogCompression";
import {
  runMaintenanceRecovery,
  type MaintenanceRecoveryReport,
  type RunMaintenanceRecoveryOptions,
} from "./SessionMaintenanceRecovery";
import { SessionAlreadyOwnedError } from "../contracts/sessionPersistenceContract";
import { getLogger } from "@openliri/infra/monitoring";

const logger = getLogger("session:kernel:maintenanceScheduler");
const DEFAULT_COLD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
// 与 2^31-1（32 位定时器上限）等价
const MAX_INTERVAL_MS = Math.pow(2, 31) - 1;

export interface SessionMaintenanceSchedulerOptions {
  legacySessionsDir: string;
  kernelSessionsDir: string;
  policyFilePath?: string;
  intervalMs: number;
  execute: boolean;
  coldAfterMs?: number;
  runRecovery?: boolean;
  now?: () => number;
  /** 测试注入；生产使用真实 compressKernelSessionLog */
  compressLog?: (
    options: CompressKernelSessionLogOptions,
  ) => Promise<CompressKernelSessionLogResult>;
  /** 测试注入；生产使用真实 runMaintenanceRecovery */
  recoverMaintenance?: (
    options: RunMaintenanceRecoveryOptions,
  ) => Promise<MaintenanceRecoveryReport>;
}

export interface SessionMaintenanceTickReport {
  startedAt: number;
  finishedAt: number;
  compressed: number;
  compressionSkippedBusy: number;
  recoveryPending: number;
  recovered: number;
  failures: string[];
}

export class SessionMaintenanceScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private inFlight: Promise<SessionMaintenanceTickReport> | null = null;

  constructor(private readonly options: SessionMaintenanceSchedulerOptions) {}

  isRunning(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (
      this.options.intervalMs <= 0 ||
      this.options.intervalMs > MAX_INTERVAL_MS ||
      this.timer !== null
    ) {
      return;
    }
    this.stopped = false;
    const timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    const maybeUnref = timer as unknown as { unref?: () => void };
    maybeUnref.unref?.();
    this.timer = timer;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 停止调度并等待正在执行的 tick 结束（关闭链使用）。 */
  async stopAndWait(): Promise<void> {
    this.stop();
    const inFlight = this.inFlight;
    if (!inFlight) return;
    try {
      await inFlight;
    } catch (err) {
      // @ignore-catch — tick 内部已聚合 failures；关闭链等待完成即可
      logger.debug("maintenanceScheduler: stopAndWait 忽略 tick 异常", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emptyReport(now: number): SessionMaintenanceTickReport {
    return {
      startedAt: now,
      finishedAt: now,
      compressed: 0,
      compressionSkippedBusy: 0,
      recoveryPending: 0,
      recovered: 0,
      failures: [],
    };
  }

  tick(): Promise<SessionMaintenanceTickReport> {
    const now = this.now();
    if (this.stopped) return Promise.resolve(this.emptyReport(now));
    if (this.inFlight) return this.inFlight;
    const run = this.runTick(now);
    this.inFlight = run;
    const cleanup = (): void => {
      if (this.inFlight === run) this.inFlight = null;
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private async runTick(startedAt: number): Promise<SessionMaintenanceTickReport> {
    const report: SessionMaintenanceTickReport = {
      startedAt,
      finishedAt: startedAt,
      compressed: 0,
      compressionSkippedBusy: 0,
      recoveryPending: 0,
      recovered: 0,
      failures: [],
    };
    logger.info("maintenanceScheduler:start", {
      intervalMs: this.options.intervalMs,
      execute: this.options.execute,
    });
    const compress =
      this.options.compressLog ?? compressKernelSessionLog;
    const recover =
      this.options.recoverMaintenance ?? runMaintenanceRecovery;
    const coldAfterMs = this.options.coldAfterMs ?? DEFAULT_COLD_AFTER_MS;

    try {
      const port = new JsonlSessionPersistence(this.options.kernelSessionsDir);
      let sessions: Array<{ sessionId: string }> = [];
      try {
        sessions = await port.list();
      } catch (err) {
        report.failures.push(
          `list: ${err instanceof Error ? err.message : String(err)}`,
        );
        logger.warn("maintenanceScheduler:fail", {
          stage: "list",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      for (const session of sessions) {
        try {
          const result = await compress({
            kernelRoot: this.options.kernelSessionsDir,
            sessionId: session.sessionId,
            minAgeMs: coldAfterMs,
            now: startedAt,
            dryRun: !this.options.execute,
          });
          if (result.compressed) {
            report.compressed += 1;
          }
          if (result.reason === "skipped-conflict") {
            report.compressionSkippedBusy += 1;
            logger.info("maintenanceScheduler:skip", {
              sessionId: session.sessionId,
              reason: result.reason,
            });
          }
          if (result.reason === "compress-error" || result.error) {
            report.failures.push(
              `${session.sessionId}: ${result.error ?? result.reason ?? "compress-error"}`,
            );
            logger.warn("maintenanceScheduler:fail", {
              sessionId: session.sessionId,
              error: result.error ?? result.reason,
            });
          }
        } catch (err) {
          if (err instanceof SessionAlreadyOwnedError) {
            report.compressionSkippedBusy += 1;
            logger.info("maintenanceScheduler:skip", {
              sessionId: session.sessionId,
              reason: "active-writer-lease",
            });
            continue;
          }
          report.failures.push(
            `${session.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          logger.warn("maintenanceScheduler:fail", {
            sessionId: session.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      report.failures.push(
        `compress: ${err instanceof Error ? err.message : String(err)}`,
      );
      logger.warn("maintenanceScheduler:fail", {
        stage: "compress",
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (this.options.runRecovery !== false) {
      try {
        const recovery = await recover({
          legacySessionsDir: this.options.legacySessionsDir,
          kernelSessionsDir: this.options.kernelSessionsDir,
          ...(this.options.policyFilePath
            ? { policyFilePath: this.options.policyFilePath }
            : {}),
          execute: this.options.execute,
        });
        report.recoveryPending = recovery.pending;
        report.recovered = recovery.recovered;
      } catch (err) {
        report.failures.push(
          `recovery: ${err instanceof Error ? err.message : String(err)}`,
        );
        logger.warn("maintenanceScheduler:fail", {
          stage: "recovery",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    report.finishedAt = this.now();
    logger.info("maintenanceScheduler:complete", {
      compressed: report.compressed,
      compressionSkippedBusy: report.compressionSkippedBusy,
      recoveryPending: report.recoveryPending,
      recovered: report.recovered,
      failures: report.failures.length,
    });
    return report;
  }
}
