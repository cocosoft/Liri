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

const logger = getLogger("session:kernel:canary");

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
    return await fn();
  } finally {
    release();
    if (policyWriteLocks.get(filePath) === tail) {
      policyWriteLocks.delete(filePath);
    }
  }
}

export class SessionCanaryPolicyStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<SessionCanaryPolicy> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { ...DEFAULT_SESSION_CANARY_POLICY };
      }
      logger.warn("canaryPolicy: 读取策略文件失败，使用默认关闭策略", {
        filePath: this.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ...DEFAULT_SESSION_CANARY_POLICY };
    }
    try {
      return normalizeSessionCanaryPolicy(JSON.parse(raw));
    } catch (err) {
      logger.warn("canaryPolicy: 策略文件损坏，使用默认关闭策略", {
        filePath: this.filePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ...DEFAULT_SESSION_CANARY_POLICY };
    }
  }

  private async saveUnlocked(
    policy: SessionCanaryPolicy,
  ): Promise<SessionCanaryPolicy> {
    const normalized = normalizeSessionCanaryPolicy(policy);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(normalized, null, 2), "utf-8");
    await fs.rename(tmpPath, this.filePath);
    return normalized;
  }

  async save(policy: SessionCanaryPolicy): Promise<SessionCanaryPolicy> {
    return withPolicyWriteLock(this.filePath, () => this.saveUnlocked(policy));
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
