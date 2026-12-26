/**
 * 结构化日志系统
 * JSON 格式输出，含 traceId/spanId
 * 对齐 OpenClaw logging subsystem
 */

import { Logger, LogLevel, type LoggerConfig } from '..';
// C1（2026-10-09）：traceId 熵源改用 crypto（统一 ID 工具）
import { randomIdSuffix } from '@openliri/infra/utils/common';
import {
  MODULE_LOG_MEMORY,
  appendLogEntry,
  clearLogMemory,
  getCurrentLogTenantId,
  getLogMemoryCount,
  type StructuredLogEntry,
  type LogSource,
} from './LogMemory.js';
import { logRedact } from './redact/LogRedact.js';

export interface StructuredLoggerConfig extends LoggerConfig {
  module: string;
  traceEnabled: boolean;
  jsonOutput: boolean;
}

export class StructuredLogger extends Logger {
  private moduleName: string;
  private traceEnabled: boolean;
  private jsonOutput: boolean;
  private traceId: string | null = null;
  private spanCounter = 0;

  constructor(config: StructuredLoggerConfig) {
    super({
      level: config.level,
      logFile: config.logFile,
      consoleOutput: config.consoleOutput !== false,
      fileOutput: config.fileOutput,
    });
    this.moduleName = config.module;
    this.traceEnabled = config.traceEnabled ?? false;
    this.jsonOutput = config.jsonOutput ?? false;
    this.logSource = 'structured';
  }

  startTrace(id?: string): string {
    this.traceId = id || `trace-${Date.now()}-${randomIdSuffix(6)}`;
    this.spanCounter = 0;
    return this.traceId;
  }

  nextSpan(): string {
    this.spanCounter++;
    return this.traceId
      ? `${this.traceId}-span${this.spanCounter}`
      : `span-${this.spanCounter}`;
  }

  getTraceId(): string | null {
    return this.traceId;
  }

  structured(
    level: LogLevel,
    message: string,
    data?: Record<string, unknown>,
    error?: Error,
    source?: LogSource
  ): void {
    const entry: StructuredLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      module: this.moduleName,
      message,
      traceId: this.traceId || undefined,
      spanId:
        this.spanCounter > 0
          ? `${this.traceId || 'default'}-span${this.spanCounter}`
          : undefined,
      data,
      error: error
        ? { name: error.name, message: error.message, stack: error.stack }
        : undefined,
      source: source || this.logSource,
      tenantId: getCurrentLogTenantId(),
    };

    // 2026-12-26：先对象级脱敏，再统一写入内存/输出，避免内存与查询接口泄露原文。
    const safeEntry = logRedact.redactJsonValue(entry);
    appendLogEntry(safeEntry);

    if (this.jsonOutput) {
      // 在对象层脱敏后序列化，保证 JSON 合法
      //（此前对整行 JSON 做正则会破坏数值/引号 ⇒ 79 行日志不可解析）。
      this.writeToOutputs(JSON.stringify(safeEntry), level);
    } else {
      const sanitized = logRedact.redact(safeEntry.message);
      this.writeToOutputs(sanitized, level);
    }
  }

  static queryLogs(filter?: {
    level?: LogLevel;
    module?: string;
    traceId?: string;
    sinceMs?: number;
    limit?: number;
  }): StructuredLogEntry[] {
    let results = [...MODULE_LOG_MEMORY];

    if (filter?.level) {
      results = results.filter((e) => e.level === filter.level);
    }
    if (filter?.module) {
      results = results.filter((e) => e.module === filter.module);
    }
    if (filter?.traceId) {
      results = results.filter((e) => e.traceId === filter.traceId);
    }
    if (filter?.sinceMs) {
      const since = Date.now() - filter.sinceMs;
      results = results.filter((e) => new Date(e.timestamp).getTime() >= since);
    }

    results.sort(
      (a, b) =>
        new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    if (filter?.limit && results.length > filter.limit) {
      results = results.slice(0, filter.limit);
    }

    return results;
  }

  static getMemoryLogCount(): number {
    return getLogMemoryCount();
  }

  static clearMemory(): void {
    clearLogMemory();
  }
}
