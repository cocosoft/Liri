/**
 * monitoring-log-query.ts — 系统日志查询/历史/分页共享逻辑（2026-12-26 Phase 0）
 *
 * 查询 API 与导出 API 共用同一套参数校验、级别归一化、租户隔离、历史合并与游标分页，
 * 避免此前两处复制筛选逻辑导致漂移。
 */

import { promises as fs } from 'fs';
import { join } from 'path';
import {
  LogLevel,
  StructuredLogger,
  getLogEntryId,
  logRedact,
  type LogSource,
  type StructuredLogEntry,
} from '@openliri/infra/monitoring';
import { resolveDataDir, resolveLogsDir } from '@openliri/infra/environment';
import { getRequestPrincipal } from '@openliri/kernel/identity/requestScope';
import type { Principal } from '@openliri/kernel/identity/principal';
import { isLocalPrincipal } from '@openliri/kernel/identity/requestScope';

export type ApiLogLevel = 'debug' | 'info' | 'warn' | 'error';

const API_LEVEL_MAP: Record<string, ApiLogLevel> = {
  debug: 'debug',
  info: 'info',
  warn: 'warn',
  warning: 'warn',
  error: 'error',
  fatal: 'error',
};

const ENTRY_LEVEL_MAP: Record<string, LogLevel> = {
  debug: LogLevel.DEBUG,
  info: LogLevel.INFO,
  warn: LogLevel.WARN,
  warning: LogLevel.WARNING,
  error: LogLevel.ERROR,
  fatal: LogLevel.FATAL,
};

const VALID_SOURCES = new Set<LogSource>([
  'logger',
  'structured',
  'otel',
  'llm',
]);

export interface MonitorLogFilters {
  level?: ApiLogLevel;
  source?: LogSource;
  search?: string;
  module?: string;
  traceId?: string;
  startTime?: number;
  endTime?: number;
}

export interface MonitorLogCursor {
  timestampMs: number;
  id: string;
}

export interface ParsedMonitorLogQuery {
  filters: MonitorLogFilters;
  limit: number;
  offset: number;
  cursor?: MonitorLogCursor;
}

export type ParseMonitorLogQueryResult =
  | { ok: true; query: ParsedMonitorLogQuery }
  | { ok: false; message: string };

export interface ApiLogEntry {
  id: string;
  level: ApiLogLevel;
  message: string;
  timestamp: number;
  source: string;
  module: string;
  traceId?: string;
  spanId?: string;
  details?: string;
  error?: string;
}

export interface ExportedLogEntry {
  timestamp: string;
  level: ApiLogLevel;
  module: string;
  source: string;
  message: string;
  data?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  error?: { name: string; message: string; stack?: string };
}

const DEFAULT_MAX_BYTES_PER_FILE = 1024 * 1024;
const DEFAULT_MAX_HISTORY_FILES = 12;

export function normalizeLogLevel(level: LogLevel | string): ApiLogLevel {
  return API_LEVEL_MAP[String(level).toLowerCase()] ?? 'info';
}

function toEntryLogLevel(raw: unknown): LogLevel {
  if (typeof raw !== 'string') return LogLevel.INFO;
  return ENTRY_LEVEL_MAP[raw.toLowerCase()] ?? LogLevel.INFO;
}

function entryTimestampMs(entry: StructuredLogEntry): number {
  const ms = Date.parse(entry.timestamp);
  return Number.isFinite(ms) ? ms : 0;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    // @ignore-catch: 循环引用/BigInt 等无法序列化时回退 String 展示
    return String(value);
  }
}

function firstDefined(input: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (input[key] !== undefined && input[key] !== null) return input[key];
  }
  return undefined;
}

function readStringParam(
  input: Record<string, unknown>,
  keys: string[]
): { ok: true; value?: string } | { ok: false; message: string } {
  const raw = firstDefined(input, keys);
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, message: `${keys[0]} 必须是字符串` };
  }
  const trimmed = raw.trim();
  return { ok: true, value: trimmed || undefined };
}

function readTimeParam(
  input: Record<string, unknown>,
  keys: string[]
): { ok: true; value?: number } | { ok: false; message: string } {
  const raw = firstDefined(input, keys);
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === 'string' && raw.trim() === '') {
    return { ok: true, value: undefined };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { ok: false, message: `${keys[0]} 必须是有效时间` };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: `${keys[0]} 必须是有效时间` };
  }
  const trimmed = raw.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && /^-?\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: true, value: numeric };
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return { ok: false, message: `${keys[0]} 必须是有效时间` };
  }
  return { ok: true, value: parsed };
}

function readIntParam(
  input: Record<string, unknown>,
  key: string,
  options: { defaultValue: number; min: number; max: number }
): { ok: true; value: number } | { ok: false; message: string } {
  const raw = input[key];
  if (raw === undefined || raw === '') {
    return { ok: true, value: options.defaultValue };
  }
  let value: number;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    value = Number(raw.trim());
  } else {
    return { ok: false, message: `${key} 必须是非负整数` };
  }
  if (!Number.isInteger(value) || value < options.min || value > options.max) {
    return {
      ok: false,
      message: `${key} 超出范围（${options.min}-${options.max}）`,
    };
  }
  return { ok: true, value };
}

function parseCursor(raw: string): MonitorLogCursor | null {
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) return null;
  const timestampMs = Number(raw.slice(0, idx));
  const id = raw.slice(idx + 1);
  if (!Number.isFinite(timestampMs) || !id) return null;
  return { timestampMs, id };
}

function encodeCursor(entry: StructuredLogEntry): string {
  return `${entryTimestampMs(entry)}:${getLogEntryId(entry)}`;
}

export function parseMonitorLogQuery(
  input: Record<string, unknown>,
  options: { defaultLimit?: number; maxLimit?: number } = {}
): ParseMonitorLogQueryResult {
  const filters: MonitorLogFilters = {};

  const levelRaw = readStringParam(input, ['level']);
  if (!levelRaw.ok) return levelRaw;
  if (levelRaw.value && levelRaw.value.toLowerCase() !== 'all') {
    const canonical = API_LEVEL_MAP[levelRaw.value.toLowerCase()];
    if (!canonical) {
      return { ok: false, message: `无效的 level：${levelRaw.value}` };
    }
    filters.level = canonical;
  }

  const sourceRaw = readStringParam(input, ['source']);
  if (!sourceRaw.ok) return sourceRaw;
  if (sourceRaw.value && sourceRaw.value !== 'all') {
    if (!VALID_SOURCES.has(sourceRaw.value as LogSource)) {
      return { ok: false, message: `无效的 source：${sourceRaw.value}` };
    }
    filters.source = sourceRaw.value as LogSource;
  }

  const search = readStringParam(input, ['search']);
  if (!search.ok) return search;
  if (search.value) filters.search = search.value;

  const moduleName = readStringParam(input, ['module']);
  if (!moduleName.ok) return moduleName;
  if (moduleName.value) filters.module = moduleName.value;

  const traceId = readStringParam(input, ['traceId', 'trace_id']);
  if (!traceId.ok) return traceId;
  if (traceId.value) filters.traceId = traceId.value;

  const startTime = readTimeParam(input, ['start_time', 'startTime']);
  if (!startTime.ok) return startTime;
  if (startTime.value !== undefined) filters.startTime = startTime.value;

  const endTime = readTimeParam(input, ['end_time', 'endTime']);
  if (!endTime.ok) return endTime;
  if (endTime.value !== undefined) filters.endTime = endTime.value;

  if (
    filters.startTime !== undefined &&
    filters.endTime !== undefined &&
    filters.startTime > filters.endTime
  ) {
    return { ok: false, message: 'start_time 不能晚于 end_time' };
  }

  const limit = readIntParam(input, 'limit', {
    defaultValue: options.defaultLimit ?? 50,
    min: 1,
    max: options.maxLimit ?? 500,
  });
  if (!limit.ok) return limit;

  const offset = readIntParam(input, 'offset', {
    defaultValue: 0,
    min: 0,
    max: 1_000_000_000,
  });
  if (!offset.ok) return offset;

  const cursorRaw = readStringParam(input, ['cursor']);
  if (!cursorRaw.ok) return cursorRaw;
  let cursor: MonitorLogCursor | undefined;
  if (cursorRaw.value) {
    const parsed = parseCursor(cursorRaw.value);
    if (!parsed) return { ok: false, message: '无效的 cursor' };
    cursor = parsed;
  }

  return {
    ok: true,
    query: {
      filters,
      limit: limit.value,
      offset: offset.value,
      cursor,
    },
  };
}

function matchesSearch(entry: StructuredLogEntry, search: string): boolean {
  const lower = search.toLowerCase();
  if (entry.message.toLowerCase().includes(lower)) return true;
  if (entry.module.toLowerCase().includes(lower)) return true;
  if (entry.traceId?.toLowerCase().includes(lower)) return true;
  if (entry.spanId?.toLowerCase().includes(lower)) return true;
  if (entry.error) {
    if (entry.error.name.toLowerCase().includes(lower)) return true;
    if (entry.error.message.toLowerCase().includes(lower)) return true;
    if (entry.error.stack?.toLowerCase().includes(lower)) return true;
  }
  if (entry.data) {
    if (safeJsonStringify(entry.data).toLowerCase().includes(lower)) {
      return true;
    }
  }
  return false;
}

export function filterLogEntries(
  entries: StructuredLogEntry[],
  query: ParsedMonitorLogQuery,
  principal: Principal = getRequestPrincipal()
): StructuredLogEntry[] {
  const local = isLocalPrincipal(principal);
  const { filters } = query;
  return entries.filter((entry) => {
    if (!local && entry.tenantId !== principal.tenantId) return false;
    if (filters.level && normalizeLogLevel(entry.level) !== filters.level) {
      return false;
    }
    if (filters.source && entry.source !== filters.source) return false;
    if (filters.module && entry.module !== filters.module) return false;
    if (filters.traceId && entry.traceId !== filters.traceId) return false;
    const ts = entryTimestampMs(entry);
    if (filters.startTime !== undefined && ts < filters.startTime) return false;
    if (filters.endTime !== undefined && ts > filters.endTime) return false;
    if (filters.search && !matchesSearch(entry, filters.search)) return false;
    return true;
  });
}

function compareEntriesDesc(
  a: StructuredLogEntry,
  b: StructuredLogEntry
): number {
  const timeDiff = entryTimestampMs(b) - entryTimestampMs(a);
  if (timeDiff !== 0) return timeDiff;
  return getLogEntryId(b).localeCompare(getLogEntryId(a));
}

function mergeLogEntries(
  memoryEntries: StructuredLogEntry[],
  historyEntries: StructuredLogEntry[]
): StructuredLogEntry[] {
  const byId = new Map<string, StructuredLogEntry>();
  for (const entry of historyEntries) {
    byId.set(getLogEntryId(entry), entry);
  }
  // 内存条目信息更完整（trace/source/data），同 ID 时覆盖历史版本。
  for (const entry of memoryEntries) {
    byId.set(getLogEntryId(entry), entry);
  }
  return Array.from(byId.values()).sort(compareEntriesDesc);
}

function parseHistoryJsonLine(
  parsed: Record<string, unknown>
): StructuredLogEntry | null {
  const rawTimestamp = parsed.timestamp;
  let timestamp: string;
  if (typeof rawTimestamp === 'string') {
    timestamp = rawTimestamp;
  } else if (
    typeof rawTimestamp === 'number' &&
    Number.isFinite(rawTimestamp)
  ) {
    timestamp = new Date(rawTimestamp).toISOString();
  } else {
    return null;
  }
  if (!Number.isFinite(Date.parse(timestamp))) return null;

  const message = typeof parsed.message === 'string' ? parsed.message : '';
  const moduleName =
    typeof parsed.module === 'string' && parsed.module ? parsed.module : 'app';
  const source =
    typeof parsed.source === 'string' &&
    VALID_SOURCES.has(parsed.source as LogSource)
      ? (parsed.source as LogSource)
      : 'logger';

  let data: Record<string, unknown> | undefined;
  const rawData = parsed.data !== undefined ? parsed.data : parsed.meta;
  if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
    data = rawData as Record<string, unknown>;
  } else if (rawData !== undefined) {
    data = { meta: rawData };
  }

  let error: StructuredLogEntry['error'];
  if (parsed.error && typeof parsed.error === 'object') {
    const errObj = parsed.error as Record<string, unknown>;
    const errMessage = typeof errObj.message === 'string' ? errObj.message : '';
    error = {
      name: typeof errObj.name === 'string' ? errObj.name : 'Error',
      message: errMessage,
      ...(typeof errObj.stack === 'string' ? { stack: errObj.stack } : {}),
    };
  }

  const entry: StructuredLogEntry = {
    timestamp,
    level: toEntryLogLevel(parsed.level),
    module: moduleName,
    message,
    source,
    ...(typeof parsed.traceId === 'string' ? { traceId: parsed.traceId } : {}),
    ...(typeof parsed.spanId === 'string' ? { spanId: parsed.spanId } : {}),
    ...(typeof parsed.tenantId === 'string'
      ? { tenantId: parsed.tenantId }
      : {}),
    ...(data !== undefined ? { data } : {}),
    ...(error !== undefined ? { error } : {}),
  };
  return logRedact.redactJsonValue(entry);
}

function parseHistoryTextLine(line: string): StructuredLogEntry | null {
  const match = line.match(/^\[([^\]]+)\] \[([A-Z]+)\] \[([^\]]+)\] (.*)$/);
  if (!match) return null;
  const [, rawTimestamp, rawLevel, moduleName, rest] = match;
  if (!Number.isFinite(Date.parse(rawTimestamp))) return null;
  const entry: StructuredLogEntry = {
    timestamp: rawTimestamp,
    level: toEntryLogLevel(rawLevel),
    module: moduleName,
    message: rest,
    source: 'logger',
  };
  return logRedact.redactJsonValue(entry);
}

function parseHistoryLine(line: string): StructuredLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parseHistoryJsonLine(parsed as Record<string, unknown>);
      }
    } catch {
      // @ignore-catch: 历史日志单行 JSON 损坏时跳过该行
      return null;
    }
    return null;
  }
  return parseHistoryTextLine(trimmed);
}

/**
 * 有界读取日志目录下的 app.log 与轮转文件（每文件仅尾读 maxBytesPerFile，最多 maxFiles 个）。
 */
export async function readLogHistoryFromDir(
  logsDir: string = resolveLogsDir(),
  options: {
    maxBytesPerFile?: number;
    maxFiles?: number;
  } = {}
): Promise<StructuredLogEntry[]> {
  const maxBytesPerFile = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_HISTORY_FILES;

  let names: string[];
  try {
    const dirents = await fs.readdir(logsDir, { withFileTypes: true });
    names = dirents
      .filter(
        (dirent) =>
          dirent.isFile() &&
          (dirent.name === 'app.log' || dirent.name.startsWith('app.log.'))
      )
      .map((dirent) => dirent.name);
  } catch {
    // @ignore-catch: 日志目录不存在/不可读时返回空历史
    return [];
  }

  const filesWithStat = await Promise.all(
    names.map(async (name) => {
      const path = join(logsDir, name);
      try {
        const stat = await fs.stat(path);
        return { path, mtimeMs: stat.mtimeMs };
      } catch {
        // @ignore-catch: 单日志文件 stat 失败跳过该文件
        return null;
      }
    })
  );
  const files = filesWithStat
    .filter((item): item is { path: string; mtimeMs: number } => item !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles);

  const entries: StructuredLogEntry[] = [];
  for (const file of files) {
    try {
      const handle = await fs.open(file.path, 'r');
      try {
        const stat = await handle.stat();
        const start = Math.max(0, stat.size - maxBytesPerFile);
        const length = stat.size - start;
        if (length <= 0) continue;
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, start);
        let text = buffer.toString('utf-8');
        if (start > 0) {
          const newlineIdx = text.indexOf('\n');
          text = newlineIdx >= 0 ? text.slice(newlineIdx + 1) : '';
        }
        for (const line of text.split(/\r?\n/)) {
          const parsed = parseHistoryLine(line);
          if (parsed) entries.push(parsed);
        }
      } finally {
        await handle.close();
      }
    } catch {
      // @ignore-catch: 单文件读取失败不阻断其余日志文件查询
    }
  }
  return entries;
}

export async function loadMonitorLogEntries(
  options: {
    logsDir?: string;
    includeHistory?: boolean;
  } = {}
): Promise<StructuredLogEntry[]> {
  const memoryEntries = StructuredLogger.queryLogs({ limit: 1000 });
  const historyEntries =
    options.includeHistory === false
      ? []
      : await readLogHistoryFromDir(options.logsDir ?? resolveLogsDir());
  return mergeLogEntries(memoryEntries, historyEntries);
}

export function paginateLogEntries(
  entries: StructuredLogEntry[],
  query: ParsedMonitorLogQuery
): {
  logs: StructuredLogEntry[];
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
} {
  const sorted = [...entries].sort(compareEntriesDesc);
  let startIndex: number;
  if (query.cursor) {
    const cursor = query.cursor;
    const idx = sorted.findIndex((entry) => {
      const ts = entryTimestampMs(entry);
      if (ts !== cursor.timestampMs) return ts < cursor.timestampMs;
      return getLogEntryId(entry) < cursor.id;
    });
    startIndex = idx === -1 ? sorted.length : idx;
  } else {
    startIndex = query.offset;
  }
  const logs = sorted.slice(startIndex, startIndex + query.limit);
  const hasMore = startIndex + logs.length < sorted.length;
  const nextCursor =
    hasMore && logs.length > 0 ? encodeCursor(logs[logs.length - 1]) : null;
  return { logs, total: sorted.length, hasMore, nextCursor };
}

export function toApiLogEntry(entry: StructuredLogEntry): ApiLogEntry {
  const safe = logRedact.redactJsonValue(entry);
  return {
    id: getLogEntryId(safe),
    level: normalizeLogLevel(safe.level),
    message: safe.message,
    timestamp: entryTimestampMs(safe),
    source: safe.source,
    module: safe.module,
    ...(safe.traceId ? { traceId: safe.traceId } : {}),
    ...(safe.spanId ? { spanId: safe.spanId } : {}),
    ...(safe.data !== undefined
      ? { details: safeJsonStringify(safe.data) }
      : safe.error
        ? { details: safe.error.message }
        : {}),
    ...(safe.error ? { error: safe.error.message } : {}),
  };
}

/**
 * 读取 `run-logs/<date>.jsonl`（有界尾读 2MB），逐行解析并对象级脱敏。
 */
export async function readRunLogEntries(options: {
  date: string;
  sessionId?: string;
  limit?: number;
  offset?: number;
}): Promise<{
  date: string;
  entries: Record<string, unknown>[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}> {
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  const filePath = join(resolveDataDir(), 'run-logs', `${options.date}.jsonl`);
  const entries: Record<string, unknown>[] = [];
  const maxTailBytes = 2 * 1024 * 1024;
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const stat = await handle.stat();
      const start = Math.max(0, stat.size - maxTailBytes);
      const length = stat.size - start;
      if (length > 0) {
        const buffer = Buffer.alloc(length);
        await handle.read(buffer, 0, length, start);
        let text = buffer.toString('utf-8');
        if (start > 0) {
          const newlineIdx = text.indexOf('\n');
          text = newlineIdx >= 0 ? text.slice(newlineIdx + 1) : '';
        }
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (
              parsed &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed)
            ) {
              const safe = logRedact.redactJsonValue(
                parsed as Record<string, unknown>
              );
              if (options.sessionId && safe.sessionId !== options.sessionId) {
                continue;
              }
              entries.push(safe);
            }
          } catch {
            // @ignore-catch: run-logs 单行 JSON 损坏时跳过
          }
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    // @ignore-catch: run-logs 文件不存在/不可读 ⇒ 返回空页
  }
  entries.reverse();
  const total = entries.length;
  const paged = entries.slice(offset, offset + limit);
  return {
    date: options.date,
    entries: paged,
    total,
    offset,
    limit,
    hasMore: offset + paged.length < total,
  };
}

export function toExportedLogEntry(
  entry: StructuredLogEntry
): ExportedLogEntry {
  const safe = logRedact.redactJsonValue(entry);
  return {
    timestamp: safe.timestamp,
    level: normalizeLogLevel(safe.level),
    module: safe.module,
    source: safe.source,
    message: safe.message,
    ...(safe.data !== undefined ? { data: safe.data } : {}),
    ...(safe.traceId ? { traceId: safe.traceId } : {}),
    ...(safe.spanId ? { spanId: safe.spanId } : {}),
    ...(safe.error ? { error: safe.error } : {}),
  };
}
