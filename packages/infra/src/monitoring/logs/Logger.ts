import { appendFile } from 'fs/promises';
import { logRedact } from './redact/LogRedact.js';
import { appendLogEntry, getCurrentLogTenantId } from './LogMemory.js';
import { LogLevel, type StructuredLogEntry, type LogSource } from './types.js';
import { logFilter } from './filter/LogFilter.js';

export { LogLevel } from './types.js';
export type { StructuredLogEntry, LogSource } from './types.js';

// ========== LogHandler 机制（方案 11：OTLP 日志导出） ==========

/**
 * 日志处理器
 * Logger 每次写入日志时回调所有已注册的处理器。
 * 用于将日志桥接到 OTel、外部存储等服务。
 */
export type LogHandler = (entry: StructuredLogEntry) => void;

/** 全局日志处理器列表 */
const logHandlers: LogHandler[] = [];

/**
 * 注册日志处理器
 * @param handler 处理器回调
 * @returns 取消注册的函数
 */
export function addLogHandler(handler: LogHandler): () => void {
  logHandlers.push(handler);
  return () => {
    const idx = logHandlers.indexOf(handler);
    if (idx >= 0) logHandlers.splice(idx, 1);
  };
}

/**
 * 移除日志处理器
 */
export function removeLogHandler(handler: LogHandler): void {
  const idx = logHandlers.indexOf(handler);
  if (idx >= 0) logHandlers.splice(idx, 1);
}

const LOG_LEVEL_PRIORITY: Record<string, number> = {
  [LogLevel.DEBUG]: 0,
  [LogLevel.INFO]: 1,
  [LogLevel.WARN]: 2,
  [LogLevel.WARNING]: 2,
  [LogLevel.ERROR]: 3,
  [LogLevel.FATAL]: 4,
};

/** ANSI 颜色码，用于控制台着色输出 */
const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
} as const;

/** 按日志级别获取对应颜色码 */
function getLevelColor(level: LogLevel): string {
  switch (level) {
    case LogLevel.DEBUG:
      return ANSI.dim;
    case LogLevel.INFO:
      return ANSI.green;
    case LogLevel.WARN:
    case LogLevel.WARNING:
      return ANSI.yellow;
    case LogLevel.ERROR:
    case LogLevel.FATAL:
      return ANSI.red;
    default:
      return ANSI.reset;
  }
}

/** 异步文件写入队列配置（可通过 setGlobalBufferConfig 覆盖） */
let globalFlushIntervalMs = 5000;
let globalMaxBufferSize = 1000;

/** 按文件路径分组的异步写入缓冲区 */
const fileWriteBuffers = new Map<string, string[]>();
/** 按文件路径串行化 appendFile，避免并发 flush 交错乱序 */
const fileWriteQueues = new Map<string, Promise<void>>();
let flushTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 启动定时 flush（惰性初始化，首次写入时触发）
 */
function ensureFlushTimer(): void {
  if (flushTimer) return;
  flushTimer = setInterval(flushAllBuffers, globalFlushIntervalMs);
  flushTimer.unref(); // 不阻止进程退出
}

/**
 * P2-1（2026-11-04，《运行态问题排查与修复方案》）：把一条日志**压成单行**再落盘。
 *
 * 背景：text 格式的 `message` / `meta` 可能自带换行（多行堆栈、多行错误说明），
 * 原实现原样入缓冲区 ⇒ 一个逻辑条目在文件里变成多行，按行解析的脚本/健康检查直接失配
 * （实测 2.5h 窗口内 1,063 行非 JSON 续行）。
 *
 * 只在**落盘**时压行（控制台仍保留多行可读性）；JSON 格式已被 `JSON.stringify` 转义，
 * 本函数对其无副作用。
 */
export function toSingleLineEntry(line: string): string {
  return line.replace(/\r\n|\n|\r/g, '\\n');
}

/**
 * 将日志行加入异步写入队列
 */
function enqueueFileWrite(filePath: string, line: string): void {
  ensureFlushTimer();

  if (!fileWriteBuffers.has(filePath)) {
    fileWriteBuffers.set(filePath, []);
  }
  const buffer = fileWriteBuffers.get(filePath)!;
  // P2-1：一条日志 = 一行（否则多行堆栈会污染按行解析）
  buffer.push(toSingleLineEntry(line));

  // 缓冲区满时立即 flush
  if (buffer.length >= globalMaxBufferSize) {
    flushFileBuffer(filePath);
  }
}

/**
 * 刷新指定文件的缓冲区（按文件路径串行 appendFile，避免并发乱序）
 */
function flushFileBuffer(filePath: string): Promise<void> {
  const buffer = fileWriteBuffers.get(filePath);
  if (!buffer || buffer.length === 0) {
    return fileWriteQueues.get(filePath) ?? Promise.resolve();
  }

  const lines = buffer.splice(0);
  fileWriteBuffers.delete(filePath);

  const previous = fileWriteQueues.get(filePath) ?? Promise.resolve();
  const writePromise = previous
    .catch(() => {})
    .then(async () => {
      const writeLines = (): Promise<void> =>
        appendFile(filePath, lines.join('\n') + '\n', 'utf-8');
      try {
        await writeLines();
      } catch {
        // appendFile 不会创建父目录 — 目录缺失时先创建再重试一次，避免日志静默丢失
        try {
          const { dirname } = await import('path');
          const { mkdir } = await import('fs/promises');
          await mkdir(dirname(filePath), { recursive: true });
          await writeLines();
        } catch (retryErr) {
          // 文件写入失败时静默处理
          // @ignore-catch: 日志写入失败不应影响主流程
          console.warn('Logger file write failed', {
            context: '文件写入失败时静默处理',
            error:
              retryErr instanceof Error ? retryErr.message : String(retryErr),
          });
        }
      }
    });
  fileWriteQueues.set(filePath, writePromise);
  void writePromise.finally(() => {
    if (fileWriteQueues.get(filePath) === writePromise) {
      fileWriteQueues.delete(filePath);
    }
  });
  return writePromise;
}

/**
 * 刷新指定文件并等待其串行写入完成（轮转前调用，避免 rename 竞态）
 */
export async function flushFile(filePath: string): Promise<void> {
  await flushFileBuffer(filePath);
  const pending = fileWriteQueues.get(filePath);
  if (pending) await pending.catch(() => {});
}

/**
 * 刷新所有文件的缓冲区
 */
async function flushAllBuffers(): Promise<void> {
  for (const filePath of Array.from(fileWriteBuffers.keys())) {
    void flushFileBuffer(filePath);
  }
  const pending = Array.from(fileWriteQueues.values());
  if (pending.length > 0) await Promise.allSettled(pending);
}

/**
 * 全局 flush：刷新所有待写入的日志到磁盘
 * 在进程退出前调用，确保日志不丢失
 */
export async function flush(): Promise<void> {
  await flushAllBuffers();
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
}

/**
 * 设置全局缓冲区配置
 * 由 LogConfigManager 注册，控制异步写入的缓冲区大小和刷新间隔
 */
export function setGlobalBufferConfig(
  maxBufferSize: number,
  flushIntervalMs: number
): void {
  if (maxBufferSize > 0) {
    globalMaxBufferSize = maxBufferSize;
  }
  if (flushIntervalMs > 0) {
    globalFlushIntervalMs = flushIntervalMs;
    // 如果已有定时器，重建以应用新间隔
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  }
}

export interface LoggerConfig {
  level?: LogLevel;
  logFile?: string;
  consoleOutput?: boolean;
  fileOutput?: boolean;
  module?: string;
  format?: 'text' | 'json';
  /** 日志来源标签，用于前端按源过滤（默认 'logger'） */
  source?: LogSource;
  /** 控制台输出是否着色（默认 false），仅对 consoleOutput 生效 */
  colorize?: boolean;
  /** 是否在日志中附带 OTEL traceId/spanId（默认 false） */
  otelTraceEnabled?: boolean;
}

let defaultLogger: Logger | null = null;

/** 按模块名缓存的 Logger 实例 */
const moduleLoggers = new Map<string, Logger>();

/** 全局配置提供者（由 LogConfigManager 注册） */
type GlobalConfigProvider = () => Partial<LoggerConfig>;
let globalConfigProvider: GlobalConfigProvider | null = null;

/**
 * 全局文件输出配置缓存。
 * 由 setGlobalConfigProvider 注册时立即计算并缓存。
 * 用途：在配置提供者注册之前创建的 Logger（如 main.ts 模块加载期执行的
 * `getLogger('main')`）构造时无法拿到 fileOutput/logFile，会在写入阶段
 * 动态读取该缓存，避免早期 Logger 永久丢失文件输出（BUG1 根因修复）。
 */
let globalFileOutput = false;
let globalLogFile: string | undefined;

/**
 * 设置全局配置提供者
 * 用于 LogConfigManager 等集中配置系统注册默认配置
 */
export function setGlobalConfigProvider(provider: GlobalConfigProvider): void {
  globalConfigProvider = provider;
  // 立即刷新文件输出缓存，供注册前创建的 Logger 在写入时动态读取
  const resolved = provider();
  globalFileOutput = resolved.fileOutput ?? false;
  globalLogFile = resolved.logFile;
}

export class Logger {
  private level: LogLevel;
  private module: string;
  private consoleOutput: boolean;
  private format: 'text' | 'json';
  private colorize: boolean;
  private otelTraceEnabled: boolean;
  protected logSource: LogSource = 'logger';
  /** 调用方是否显式指定了文件输出（非 undefined 时优先于全局配置） */
  private explicitFileOutput: boolean | undefined;
  private explicitLogFile: string | undefined;

  constructor(config: LoggerConfig = {}) {
    // 合并全局配置提供者的默认值
    const globalDefaults = globalConfigProvider ? globalConfigProvider() : {};
    const merged: LoggerConfig = { ...globalDefaults, ...config };

    this.level = merged.level ?? LogLevel.INFO;
    this.module = merged.module ?? 'app';
    this.consoleOutput = merged.consoleOutput !== false;
    this.format = merged.format ?? 'text';
    this.colorize = merged.colorize ?? false;
    this.otelTraceEnabled = merged.otelTraceEnabled ?? false;
    if (merged.source) this.logSource = merged.source;

    // 记录调用方是否显式指定文件输出。未显式指定时，写入阶段动态读取全局
    // 配置缓存，使 setGlobalConfigProvider 注册前创建的 Logger 也能写文件。
    this.explicitFileOutput = config.fileOutput;
    this.explicitLogFile = config.logFile;
  }

  /**
   * 解析文件输出是否启用。
   * 调用方显式指定时以显式值为准；否则读取全局配置缓存（动态），
   * 保证在 setGlobalConfigProvider 注册前创建的 Logger 也能写入文件。
   */
  private resolveFileOutput(): boolean {
    if (this.explicitFileOutput !== undefined) return this.explicitFileOutput;
    return globalFileOutput;
  }

  /**
   * 解析日志文件路径（同上，未显式指定时动态读取全局配置缓存）。
   */
  private resolveLogFile(): string | undefined {
    if (this.explicitLogFile !== undefined) return this.explicitLogFile;
    return globalLogFile;
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.level];
  }

  private formatMessage(
    level: LogLevel,
    message: string,
    meta: unknown,
    timestamp: string
  ): string {
    if (this.format === 'json') {
      const entry: Record<string, unknown> = {
        timestamp,
        level,
        module: this.module,
        message,
      };
      if (meta !== undefined) {
        entry.meta = meta;
      }
      return JSON.stringify(entry);
    }

    const metaStr =
      meta !== undefined
        ? ` ${typeof meta === 'string' ? meta : JSON.stringify(meta)}`
        : '';
    return `[${timestamp}] [${level.toUpperCase()}] [${this.module}] ${message}${metaStr}`;
  }

  protected write(level: LogLevel, message: string, meta?: unknown): void {
    if (!this.shouldLog(level)) return;

    // LogFilter 子系统过滤
    if (!logFilter.shouldInclude(this.module, level, message)) return;

    const timestamp = new Date().toISOString();
    const metaObj =
      meta !== undefined && typeof meta === 'object' && meta !== null
        ? (meta as Record<string, unknown>)
        : undefined;
    const traceId =
      typeof metaObj?.traceId === 'string' ? metaObj.traceId : undefined;
    const spanId =
      typeof metaObj?.spanId === 'string' ? metaObj.spanId : undefined;

    const isPlainObjectMeta =
      meta !== null && typeof meta === 'object' && !Array.isArray(meta);
    // 将日志条目写入内存，供日志查询接口使用。
    // 非普通对象 meta 规范化为 { meta }，与历史 JSON 解析表示保持一致。
    const logEntry: StructuredLogEntry = {
      timestamp,
      level,
      module: this.module,
      message,
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      data:
        meta !== undefined
          ? isPlainObjectMeta
            ? (meta as Record<string, unknown>)
            : ({ meta } as Record<string, unknown>)
          : undefined,
      source: this.logSource,
      tenantId: getCurrentLogTenantId(),
    };
    // 2026-12-26：脱敏前移到内存/handler/输出之前，避免原文经查询与导出泄露。
    // 对象级脱敏保证 JSON 输出仍合法（不再对已序列化文本做正则替换）。
    const safeEntry = logRedact.redactJsonValue(logEntry);
    appendLogEntry(safeEntry);

    const sanitized =
      this.format === 'json'
        ? JSON.stringify({
            timestamp: safeEntry.timestamp,
            level: safeEntry.level,
            module: safeEntry.module,
            message: safeEntry.message,
            source: safeEntry.source,
            ...(safeEntry.data !== undefined
              ? {
                  meta: isPlainObjectMeta
                    ? safeEntry.data
                    : safeEntry.data.meta,
                }
              : {}),
            ...(safeEntry.tenantId ? { tenantId: safeEntry.tenantId } : {}),
            ...(safeEntry.traceId ? { traceId: safeEntry.traceId } : {}),
            ...(safeEntry.spanId ? { spanId: safeEntry.spanId } : {}),
          })
        : logRedact.redact(this.formatMessage(level, message, meta, timestamp));
    this.writeToOutputs(sanitized, level);

    // 通知全局日志处理器（如 OTelLoggerAdapter）
    for (const handler of logHandlers) {
      try {
        handler(safeEntry);
      } catch (err) {
        // 处理器异常不中断主流程

        console.debug('Logger handler exception', {
          context: '处理器异常不中断主流程',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * 仅输出到控制台/文件，不入内存
   * 供 StructuredLogger 等子类复用，避免重复写入内存
   */
  protected writeToOutputs(sanitized: string, level: LogLevel): void {
    if (this.consoleOutput) {
      const output = this.colorize
        ? `${getLevelColor(level)}${sanitized}${ANSI.reset}`
        : sanitized;

      switch (level) {
        case LogLevel.DEBUG:
          console.debug(output);
          break;
        case LogLevel.INFO:
          console.info(output);
          break;
        case LogLevel.WARN:
        case LogLevel.WARNING:
          console.warn(output);
          break;
        case LogLevel.ERROR:
        case LogLevel.FATAL:
          console.error(output);
          break;
      }
    }

    if (this.resolveFileOutput()) {
      const logFilePath = this.resolveLogFile();
      if (logFilePath) {
        // 文件输出不着色
        enqueueFileWrite(logFilePath, sanitized);
      }
    }
  }

  debug(message: string, meta?: unknown): void {
    this.write(LogLevel.DEBUG, message, meta);
  }

  info(message: string, meta?: unknown): void {
    this.write(LogLevel.INFO, message, meta);
  }

  warn(message: string, meta?: unknown): void {
    this.write(LogLevel.WARN, message, meta);
  }

  warning(message: string, meta?: unknown): void {
    this.write(LogLevel.WARNING, message, meta);
  }

  /**
   * 记录错误日志
   * - 传入 Error 对象时，自动提取 name/message/stack
   * - 传入字符串时作为普通日志消息处理
   */
  error(message: string, meta?: unknown): void;
  error(message: string, error: Error): void;
  error(message: string, errorOrMeta?: unknown | Error): void {
    if (errorOrMeta instanceof Error) {
      this.write(LogLevel.ERROR, message, {
        error: errorOrMeta.message,
        stack: errorOrMeta.stack,
        name: errorOrMeta.name,
      });
      return;
    }
    this.write(LogLevel.ERROR, message, errorOrMeta);
  }

  fatal(message: string, meta?: unknown): void {
    this.write(LogLevel.FATAL, message, meta);
  }
}

/**
 * 获取 Logger 实例
 * @param module - 模块名，用于按模块区分日志来源
 *   - 传入模块名时，按模块名缓存实例，同一模块多次调用返回同一实例
 *   - 不传时返回默认的 'app' 单例
 */
export function getLogger(module?: string): Logger {
  if (module) {
    if (!moduleLoggers.has(module)) {
      moduleLoggers.set(
        module,
        new Logger({ module, level: LogLevel.INFO, format: 'json' })
      );
    }
    return moduleLoggers.get(module)!;
  }

  if (!defaultLogger) {
    defaultLogger = new Logger({ level: LogLevel.INFO, format: 'json' });
  }
  return defaultLogger;
}

export function createLogger(config: LoggerConfig = {}): Logger {
  return new Logger({ format: 'json', ...config });
}
