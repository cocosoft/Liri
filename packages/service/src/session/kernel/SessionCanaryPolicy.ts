/**
 * 阶段 P3（2026-12-22）：按会话 canary 事实源路由策略与持久化策略存储。
 *
 * 目标：逐步将事实源从旧存储切到新内核（先测试会话 → 新会话 → 低风险用户会话），
 * 并保留按会话回退（disableList 优先于一切启用规则）。
 */
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import { AppError, ErrorCategory, ErrorSeverity } from "@openliri/infra/error";
import { KERNEL_METRIC, kernelMetrics } from "./SessionKernelMetrics";

const logger = getLogger("session:kernel:canary");

export class SessionCanaryPolicyCorruptionError extends AppError {
  readonly filePath: string;
  constructor(filePath: string, reason: string) {
    super(
      `session canary policy corrupt: ${filePath}: ${reason}`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      "SESSION_POLICY_CORRUPT",
      { filePath, reason },
    );
    this.name = "SessionCanaryPolicyCorruptionError";
    this.filePath = filePath;
  }
}

export const POLICY_LOAD_STATUS = {
  ok: 0,
  missing: 1,
  backup: 2,
  corrupt: 3,
} as const;

export type PolicyLoadStatus =
  (typeof POLICY_LOAD_STATUS)[keyof typeof POLICY_LOAD_STATUS];

export interface PolicyLoadStatusSnapshot {
  status: PolicyLoadStatus;
  degraded: boolean;
  filePath: string;
}

export const SESSION_FACT_SOURCE = {
  legacy: "legacy",
  kernel: "kernel",
} as const;

export type SessionFactSource =
  (typeof SESSION_FACT_SOURCE)[keyof typeof SESSION_FACT_SOURCE];

export const SESSION_CANARY_MODE = {
  off: "off",
  allowlist: "allowlist",
  newSessions: "new-sessions",
  all: "all",
} as const;

export type SessionCanaryMode =
  (typeof SESSION_CANARY_MODE)[keyof typeof SESSION_CANARY_MODE];

export interface SessionCanaryPolicy {
  mode: SessionCanaryMode;
  /** 显式切换到新内核的会话（allowlist 模式/灰度名单） */
  allowlist: string[];
  /** 回退到旧事实源的会话（优先级最高） */
  disableList: string[];
  /**
   * 已完成切换（已写内核事件）的会话：旧投影不再随内核写入更新，
   * 因此后续决策跳过影子门禁；回退时从本集合移除。
   */
  switched: string[];
}

export const DEFAULT_SESSION_CANARY_POLICY: SessionCanaryPolicy = {
  mode: SESSION_CANARY_MODE.off,
  allowlist: [],
  disableList: [],
  switched: [],
};

const VALID_MODES = new Set<string>(Object.values(SESSION_CANARY_MODE));

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) seen.add(item);
  }
  return [...seen].sort();
}

function parseStoredSessionCanaryPolicy(raw: unknown): SessionCanaryPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid policy payload: expected object");
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.mode !== "string" || !VALID_MODES.has(record.mode)) {
    throw new Error(`invalid policy mode: ${String(record.mode)}`);
  }
  for (const field of ["allowlist", "disableList", "switched"] as const) {
    const value = record[field];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.some((item) => typeof item !== "string")
    ) {
      throw new Error(`invalid policy ${field}: expected string array`);
    }
  }
  return normalizeSessionCanaryPolicy(raw);
}

export function normalizeSessionCanaryPolicy(
  raw: unknown,
): SessionCanaryPolicy {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_SESSION_CANARY_POLICY };
  }
  const record = raw as Record<string, unknown>;
  const mode =
    typeof record.mode === "string" && VALID_MODES.has(record.mode)
      ? (record.mode as SessionCanaryMode)
      : SESSION_CANARY_MODE.off;
  return {
    mode,
    allowlist: normalizeStringList(record.allowlist),
    disableList: normalizeStringList(record.disableList),
    switched: normalizeStringList(record.switched),
  };
}

export interface ResolveFactSourceOptions {
  /** 是否新会话（new-sessions 模式下仅新会话切内核） */
  isNewSession?: boolean;
}

export function resolveSessionFactSource(
  policy: SessionCanaryPolicy,
  sessionId: string,
  options: ResolveFactSourceOptions = {},
): SessionFactSource {
  if (!sessionId) return SESSION_FACT_SOURCE.legacy;
  // 回退优先：已回退会话即使在全量/allowlist 模式也走旧事实源
  if (policy.disableList.includes(sessionId)) {
    return SESSION_FACT_SOURCE.legacy;
  }
  if (policy.mode === SESSION_CANARY_MODE.off) {
    return SESSION_FACT_SOURCE.legacy;
  }
  if (policy.switched.includes(sessionId)) {
    return SESSION_FACT_SOURCE.kernel;
  }
  if (policy.allowlist.includes(sessionId)) {
    return SESSION_FACT_SOURCE.kernel;
  }
  if (policy.mode === SESSION_CANARY_MODE.all) {
    return SESSION_FACT_SOURCE.kernel;
  }
  if (policy.mode === SESSION_CANARY_MODE.newSessions && options.isNewSession) {
    return SESSION_FACT_SOURCE.kernel;
  }
  return SESSION_FACT_SOURCE.legacy;
}

const policyWriteLocks = new Map<string, Promise<void>>();
const POLICY_LOCK_WAIT_TIMEOUT_MS = 30_000;
const POLICY_BACKUP_SUFFIX = ".last-good.json";

function isPolicyProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // @ignore-catch — 进程探测失败按 EPERM 规则区分存活/不存在
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function writePolicyFileDurable(
  filePath: string,
  payload: unknown,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tmpPath, "w");
    await handle.writeFile(JSON.stringify(payload, null, 2), "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, filePath);
    try {
      const dirHandle = await fs.open(path.dirname(filePath), "r");
      try {
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
    } catch (dirErr) {
      const code = (dirErr as NodeJS.ErrnoException).code;
      if (
        code === "EISDIR" ||
        code === "EPERM" ||
        code === "EACCES" ||
        code === "ENOTSUP" ||
        code === "EINVAL"
      ) {
        // @ignore-catch — 平台不支持目录 fsync 的显式降级，已记录 debug
        logger.debug("canaryPolicy: 当前平台不支持目录 fsync", {
          filePath,
          code,
        });
      } else {
        throw dirErr;
      }
    }
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误
        logger.debug("canaryPolicy: 关闭策略临时句柄失败", {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fs.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始写入错误
      logger.debug("canaryPolicy: 清理策略临时文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

async function withPolicyFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = `${filePath}.lock`;
  const ownerPath = path.join(lockDir, "owner.json");
  const owner = {
    pid: process.pid,
    processStartedAt: Math.round(Date.now() - process.uptime() * 1000),
    nonce: randomUUID(),
  };
  const ownerRaw = JSON.stringify(owner);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + POLICY_LOCK_WAIT_TIMEOUT_MS;
  for (;;) {
    try {
      await fs.mkdir(lockDir);
      await fs.writeFile(ownerPath, ownerRaw, "utf-8");
      break;
    } catch (err) {
      // @ignore-catch — 非 EEXIST 显式重抛，EEXIST 进入等待/陈旧锁回收
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        const raw = await fs.readFile(ownerPath, "utf-8");
        const parsed = JSON.parse(raw) as {
          pid?: unknown;
          processStartedAt?: unknown;
        };
        if (typeof parsed.pid !== "number" || parsed.pid <= 0) {
          stale = false;
        } else if (parsed.pid === process.pid) {
          stale =
            typeof parsed.processStartedAt === "number" &&
            Math.abs(parsed.processStartedAt - owner.processStartedAt) > 2000;
        } else {
          stale = !isPolicyProcessAlive(parsed.pid);
        }
      } catch (readErr) {
        // @ignore-catch — owner 不可读时按仍被占有处理（超时/陈旧回收）
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
          try {
            const st = await fs.stat(lockDir);
            stale = Date.now() - st.mtimeMs > POLICY_LOCK_WAIT_TIMEOUT_MS;
          } catch {
            // @ignore-catch — stat 失败按仍被占有处理
            stale = false;
          }
        }
      }
      if (stale) {
        const stalePath = `${lockDir}.stale.${randomUUID()}`;
        try {
          await fs.rename(lockDir, stalePath);
          await fs.rm(stalePath, { recursive: true, force: true });
          continue;
        } catch (renameErr) {
          // @ignore-catch — 回收竞争失败继续等待
          logger.debug("canaryPolicy: 回收陈旧策略锁失败", {
            filePath,
            error:
              renameErr instanceof Error
                ? renameErr.message
                : String(renameErr),
          });
        }
      }
      if (Date.now() > deadline) {
        throw new Error(
          `canaryPolicy: timed out waiting for policy lock: ${filePath}`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const current = await fs.readFile(ownerPath, "utf-8");
      if (current === ownerRaw) {
        await fs.rm(lockDir, { recursive: true, force: true });
      }
    } catch (err) {
      // @ignore-catch — 锁释放失败不掩盖业务结果，已记录 warn
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn("canaryPolicy: 释放策略协调锁失败", {
          filePath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

async function withPolicyWriteLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = policyWriteLocks.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  policyWriteLocks.set(filePath, tail);
  await previous;
  try {
    return await withPolicyFileLock(filePath, fn);
  } finally {
    release();
    if (policyWriteLocks.get(filePath) === tail) {
      policyWriteLocks.delete(filePath);
    }
  }
}

export class SessionCanaryPolicyStore {
  private lastLoadStatus: PolicyLoadStatusSnapshot;

  constructor(private readonly filePath: string) {
    this.lastLoadStatus = {
      status: POLICY_LOAD_STATUS.ok,
      degraded: false,
      filePath,
    };
  }

  getLastLoadStatus(): PolicyLoadStatusSnapshot {
    return { ...this.lastLoadStatus };
  }

  private async readBackupPolicy(): Promise<SessionCanaryPolicy | null> {
    const backupPath = `${this.filePath}${POLICY_BACKUP_SUFFIX}`;
    try {
      const raw = await fs.readFile(backupPath, "utf-8");
      return parseStoredSessionCanaryPolicy(JSON.parse(raw));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      logger.warn("canaryPolicy: 读取 last-good 备份失败", {
        filePath: this.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async load(): Promise<SessionCanaryPolicy> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        this.lastLoadStatus = {
          status: POLICY_LOAD_STATUS.missing,
          degraded: false,
          filePath: this.filePath,
        };
        return { ...DEFAULT_SESSION_CANARY_POLICY };
      }
      kernelMetrics.inc(KERNEL_METRIC.policyCorrupt);
      this.lastLoadStatus = {
        status: POLICY_LOAD_STATUS.corrupt,
        degraded: true,
        filePath: this.filePath,
      };
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn("canaryPolicy: 读取策略文件失败，按损坏 fail-closed", {
        filePath: this.filePath,
        error: reason,
      });
      throw new SessionCanaryPolicyCorruptionError(this.filePath, reason);
    }
    try {
      const parsed = parseStoredSessionCanaryPolicy(JSON.parse(raw));
      this.lastLoadStatus = {
        status: POLICY_LOAD_STATUS.ok,
        degraded: false,
        filePath: this.filePath,
      };
      return parsed;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const backup = await this.readBackupPolicy();
      if (backup) {
        kernelMetrics.inc(KERNEL_METRIC.policyDegraded);
        this.lastLoadStatus = {
          status: POLICY_LOAD_STATUS.backup,
          degraded: true,
          filePath: this.filePath,
        };
        logger.warn("canaryPolicy: 策略主文件损坏，已从 last-good 备份恢复", {
          filePath: this.filePath,
          error: reason,
        });
        return backup;
      }
      kernelMetrics.inc(KERNEL_METRIC.policyCorrupt);
      this.lastLoadStatus = {
        status: POLICY_LOAD_STATUS.corrupt,
        degraded: true,
        filePath: this.filePath,
      };
      logger.warn(
        "canaryPolicy: 策略主文件与 last-good 备份均损坏，fail-closed",
        {
          filePath: this.filePath,
          error: reason,
        },
      );
      throw new SessionCanaryPolicyCorruptionError(this.filePath, reason);
    }
  }

  private async saveUnlocked(
    policy: SessionCanaryPolicy,
  ): Promise<SessionCanaryPolicy> {
    const normalized = normalizeSessionCanaryPolicy(policy);
    await writePolicyFileDurable(this.filePath, normalized);
    try {
      await writePolicyFileDurable(
        `${this.filePath}${POLICY_BACKUP_SUFFIX}`,
        normalized,
      );
    } catch (backupErr) {
      // @ignore-catch — 主策略已成功发布；备份失败显式降级并记录，不掩盖主结果
      kernelMetrics.inc(KERNEL_METRIC.policyDegraded);
      logger.warn("canaryPolicy: 写入 last-good 备份失败", {
        filePath: this.filePath,
        error:
          backupErr instanceof Error ? backupErr.message : String(backupErr),
      });
    }
    this.lastLoadStatus = {
      status: POLICY_LOAD_STATUS.ok,
      degraded: false,
      filePath: this.filePath,
    };
    return normalized;
  }

  async save(policy: SessionCanaryPolicy): Promise<SessionCanaryPolicy> {
    const normalized = normalizeSessionCanaryPolicy(policy);
    return withPolicyWriteLock(this.filePath, () =>
      this.saveUnlocked(normalized)
    );
  }

  /** 添加回退会话（所有模式下都优先回旧事实源；同时摘除已切换标记） */
  async disableSession(sessionId: string): Promise<SessionCanaryPolicy> {
    return withPolicyWriteLock(this.filePath, async () => {
      const current = await this.load();
      const next: SessionCanaryPolicy = {
        ...current,
        disableList: normalizeStringList([...current.disableList, sessionId]),
        switched: current.switched.filter((id) => id !== sessionId),
      };
      return this.saveUnlocked(next);
    });
  }

  /** 恢复会话切换资格（移除回退黑名单） */
  async enableSession(sessionId: string): Promise<SessionCanaryPolicy> {
    return withPolicyWriteLock(this.filePath, async () => {
      const current = await this.load();
      const next: SessionCanaryPolicy = {
        ...current,
        disableList: current.disableList.filter((id) => id !== sessionId),
      };
      return this.saveUnlocked(next);
    });
  }

  /** 标记会话已完成内核切换（后续跳过影子门禁；需先处于可切换策略内） */
  async markSwitched(sessionId: string): Promise<SessionCanaryPolicy> {
    return withPolicyWriteLock(this.filePath, async () => {
      const current = await this.load();
      if (current.switched.includes(sessionId)) return current;
      const next: SessionCanaryPolicy = {
        ...current,
        switched: normalizeStringList([...current.switched, sessionId]),
      };
      return this.saveUnlocked(next);
    });
  }
}
