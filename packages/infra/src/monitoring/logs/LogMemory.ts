/**
 * 日志内存存储
 * 用于日志查询接口，存储最近的日志条目
 */

import { LogLevel, type LogSource, type StructuredLogEntry } from './types.js';
import { createHash } from 'crypto';
import {
  getRequestPrincipal,
  isLocalPrincipal,
} from '@openliri/kernel/identity/requestScope.js';

export type { LogSource, StructuredLogEntry };

/** 内存日志存储，最多保留 1000 条 */
export const MODULE_LOG_MEMORY: StructuredLogEntry[] = [];
export const MAX_MEMORY_ENTRIES = 1000;

/** P2-2.10: 日志去重 — 已记录的 logEntryId 集合（滑动窗口） */
const dedupSet = new Set<string>();
const MAX_DEDUP_SIZE = 2000;

/**
 * 当前请求身份对应的日志租户归属。
 * 本地身份 / 后台任务 / 无作用域 ⇒ undefined（桌面端不写租户字段）。
 */
export function getCurrentLogTenantId(): string | undefined {
  const principal = getRequestPrincipal();
  return isLocalPrincipal(principal) ? undefined : principal.tenantId;
}

function serializeLogData(data: unknown): string {
  if (data === undefined) return '';
  try {
    return JSON.stringify(data) ?? '';
  } catch {
    // @ignore-catch: 非法 data 使用稳定占位符参与身份计算
    return '[unserializable]';
  }
}

/** 生成日志条目的稳定去重/查询 ID（跨请求一致；含模块/来源/级别/data/error） */
export function getLogEntryId(entry: StructuredLogEntry): string {
  const identity = JSON.stringify([
    entry.tenantId ?? '',
    entry.level,
    entry.module ?? '',
    entry.source ?? '',
    entry.traceId ?? '',
    entry.spanId ?? '',
    entry.timestamp,
    entry.message,
    serializeLogData(entry.data),
    entry.error?.message ?? '',
  ]);
  return createHash('sha256').update(identity).digest('hex').substring(0, 16);
}

/**
 * 添加日志条目到内存存储（带去重）
 */
export function appendLogEntry(entry: StructuredLogEntry): void {
  // 兜底：调用方未显式携带 tenantId 时，从当前请求作用域补齐（非本地身份）。
  const tenantId = entry.tenantId ?? getCurrentLogTenantId();
  const scopedEntry =
    entry.tenantId === undefined && tenantId !== undefined
      ? { ...entry, tenantId }
      : entry;

  // P2-2.10: 去重 — 同一 trace/span/timestamp/message 的日志只保留一条
  const entryId = getLogEntryId(scopedEntry);
  if (dedupSet.has(entryId)) {
    return;
  }
  dedupSet.add(entryId);

  // 滑动窗口限制去重集合大小
  if (dedupSet.size > MAX_DEDUP_SIZE) {
    const oldest = MODULE_LOG_MEMORY[0];
    if (oldest) {
      dedupSet.delete(getLogEntryId(oldest));
    }
  }

  MODULE_LOG_MEMORY.push(scopedEntry);
  if (MODULE_LOG_MEMORY.length > MAX_MEMORY_ENTRIES) {
    MODULE_LOG_MEMORY.shift();
  }
}

/**
 * 清空内存日志存储
 */
export function clearLogMemory(): void {
  MODULE_LOG_MEMORY.length = 0;
}

/**
 * 获取内存日志数量
 */
export function getLogMemoryCount(): number {
  return MODULE_LOG_MEMORY.length;
}
