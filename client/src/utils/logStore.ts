/**
 * LogStore — 前端日志持久化存储
 *
 * - 内存环（最近 500 条 / 512KB 上限）+ 防抖批量落盘 localStorage；
 * - 写入前脱敏并归一化 Error / 循环引用 / BigInt；
 * - subscribe 供 useSyncExternalStore 订阅；storage 事件做跨标签页同步；
 * - localStorage 写失败时通过 getPersistError() 暴露，不再静默丢失。
 */

type LogLevel = "debug" | "info" | "warn" | "error";

export interface FrontendLogEntry {
  id: string;
  timestamp: number;
  level: LogLevel;
  module: string;
  message: string;
  data?: unknown;
}

export type FrontendLogListener = () => void;

/** 前端日志本地存储键（旧数据同名迁移） */
export const FRONTEND_LOG_STORAGE_KEY = "liri-frontend-logs";
const MAX_LOGS = 500;
const MAX_STORAGE_BYTES = 512 * 1024;
const LOG_STORE_PERSIST_DEBOUNCE_MS = 250;

let memoryLogs: FrontendLogEntry[] | null = null;
let snapshotCache: FrontendLogEntry[] = [];
let snapshotInitialized = false;
let levelCountsCache: Record<string, number> = {};
let persistError: string | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<FrontendLogListener>();

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length * 2;
}

function redactString(text: string): string {
  return text
    .replace(
      /(api[_-]?key|token|password|passwd|secret|authorization)(["'\s:=]+)([^\s"',}]+)/gi,
      "$1$2***REDACTED***",
    )
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***REDACTED***")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***REDACTED***");
}

function normalizeData(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): unknown {
  if (depth > 6) return "[Truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return "[Function]";
  if (typeof value === "symbol") return value.toString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? { stack: redactString(value.stack) } : {}),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out = value.map((item) => normalizeData(item, seen, depth + 1));
    seen.delete(value);
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") {
        continue;
      }
      if (item === undefined) continue;
      out[key] = normalizeData(item, seen, depth + 1);
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

function normalizeEntry(raw: unknown): FrontendLogEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<FrontendLogEntry>;
  if (
    typeof item.timestamp !== "number" ||
    typeof item.message !== "string" ||
    typeof item.level !== "string"
  ) {
    return null;
  }
  const level = ["debug", "info", "warn", "error"].includes(item.level)
    ? (item.level as LogLevel)
    : "info";
  return {
    id: typeof item.id === "string" ? item.id : generateId(),
    timestamp: item.timestamp,
    level,
    module: typeof item.module === "string" ? item.module : "unknown",
    message: redactString(item.message),
    ...(item.data !== undefined ? { data: normalizeData(item.data) } : {}),
  };
}

function readStoredLogs(): FrontendLogEntry[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(FRONTEND_LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FrontendLogEntry[] = [];
    for (const item of parsed) {
      const normalized = normalizeEntry(item);
      if (normalized) out.push(normalized);
    }
    return out.slice(-MAX_LOGS);
  } catch (err) {
    // 不使用 createLogger：避免与 logger.ts 循环依赖/递归写日志
    // eslint-disable-next-line no-console
    console.info("[logStore] 前端日志存储读取失败，返回空", {
      error: err instanceof Error ? err.message : String(err),
      dataPreview: raw ? String(raw).slice(0, 200) : String(raw),
    });
    return [];
  }
}

function ensureMemoryLogs(): FrontendLogEntry[] {
  if (!memoryLogs) memoryLogs = readStoredLogs();
  return memoryLogs;
}

function trimLogs(logs: FrontendLogEntry[]): void {
  while (logs.length > MAX_LOGS) logs.shift();
  let serialized = JSON.stringify(logs);
  while (byteLength(serialized) > MAX_STORAGE_BYTES && logs.length > 1) {
    logs.shift();
    serialized = JSON.stringify(logs);
  }
  if (byteLength(serialized) > MAX_STORAGE_BYTES && logs.length === 1) {
    logs.length = 0;
  }
}

function refreshSnapshot(): void {
  const logs = ensureMemoryLogs();
  snapshotInitialized = true;
  snapshotCache = [...logs].sort((a, b) => b.timestamp - a.timestamp);
  levelCountsCache = {};
  for (const log of snapshotCache) {
    levelCountsCache[log.level] = (levelCountsCache[log.level] || 0) + 1;
  }
}

/** 只读快照：初始化一次后返回稳定引用，避免 useSyncExternalStore 无限重渲染 */
function readSnapshot(): FrontendLogEntry[] {
  ensureMemoryLogs();
  if (!snapshotInitialized) refreshSnapshot();
  return snapshotCache;
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // 单个订阅者异常不影响其他订阅者
    }
  }
}

function persistNow(): void {
  const logs = ensureMemoryLogs();
  trimLogs(logs);
  try {
    localStorage.setItem(FRONTEND_LOG_STORAGE_KEY, JSON.stringify(logs));
    if (persistError !== null) {
      persistError = null;
      notify();
    }
  } catch (err) {
    persistError = err instanceof Error ? err.message : String(err);
    notify();
  }
}

function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow();
  }, LOG_STORE_PERSIST_DEBOUNCE_MS);
}

function flush(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistNow();
}

function subscribe(listener: FrontendLogListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// 跨标签页同步 + 页面隐藏时刷盘（仅浏览器环境）
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== FRONTEND_LOG_STORAGE_KEY && event.key !== null) {
      return;
    }
    memoryLogs = null;
    refreshSnapshot();
    notify();
  });
  window.addEventListener("pagehide", () => {
    flush();
  });
}

export const logStore = {
  /** 添加日志条目（写入前脱敏 + 归一化，防抖批量落盘） */
  add(level: LogLevel, module: string, message: string, data?: unknown): void {
    const logs = ensureMemoryLogs();
    const entry: FrontendLogEntry = {
      id: generateId(),
      timestamp: Date.now(),
      level,
      module,
      message: redactString(message),
      ...(data !== undefined ? { data: normalizeData(data) } : {}),
    };
    logs.push(entry);
    trimLogs(logs);
    refreshSnapshot();
    schedulePersist();
    notify();
  },

  /** 查询日志（最新在前） */
  query(
    options: {
      level?: LogLevel;
      module?: string;
      search?: string;
      startTime?: number;
      endTime?: number;
      limit?: number;
      offset?: number;
    } = {},
  ): { logs: FrontendLogEntry[]; total: number } {
    let logs = readSnapshot();
    if (options.startTime !== undefined) {
      const startTime = options.startTime;
      logs = logs.filter((log) => log.timestamp >= startTime);
    }
    if (options.endTime !== undefined) {
      const endTime = options.endTime;
      logs = logs.filter((log) => log.timestamp <= endTime);
    }
    if (options.level) {
      logs = logs.filter((log) => log.level === options.level);
    }
    if (options.module) {
      const moduleLower = options.module.toLowerCase();
      logs = logs.filter((log) =>
        log.module.toLowerCase().includes(moduleLower),
      );
    }
    if (options.search) {
      const searchLower = options.search.toLowerCase();
      logs = logs.filter(
        (log) =>
          log.message.toLowerCase().includes(searchLower) ||
          log.module.toLowerCase().includes(searchLower),
      );
    }
    const total = logs.length;
    const offset = options.offset || 0;
    const limit = options.limit || 50;
    return {
      logs: logs.slice(offset, offset + limit),
      total,
    };
  },

  /** 稳定快照（供 useSyncExternalStore 使用；未变更时返回同一引用） */
  getSnapshot(): FrontendLogEntry[] {
    return readSnapshot();
  },

  subscribe,

  /** 全部日志（最新在前） */
  getAll(): FrontendLogEntry[] {
    return [...readSnapshot()];
  },

  /** 清空所有日志 */
  clear(): void {
    memoryLogs = [];
    refreshSnapshot();
    schedulePersist();
    notify();
  },

  count(): number {
    return ensureMemoryLogs().length;
  },

  /** 指定级别数量（O(1) 缓存） */
  countByLevel(level: LogLevel): number {
    readSnapshot();
    return levelCountsCache[level] || 0;
  },

  /** 最近一次持久化失败原因（成功后清空） */
  getPersistError(): string | null {
    return persistError;
  },

  /** 立即同步落盘（页面隐藏/测试/退出前） */
  flush,
};
