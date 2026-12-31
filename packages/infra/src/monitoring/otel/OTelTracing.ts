//
/**
 * OpenTelemetry 追踪系统
 */

import {
  INVALID_SPAN_CONTEXT,
  trace,
  Tracer,
  Span,
  SpanStatusCode,
  context,
} from '@opentelemetry/api';

import { getLogger } from '../logs/Logger';
import {
  APP_VERSION,
  OTEL_MAX_ACTIVE_SPANS,
  OTEL_OVERFLOW_WARN_INTERVAL_MS,
  OTEL_STALE_AUDIT_INTERVAL_MS,
  OTEL_STALE_SPAN_MS,
} from '@openliri/infra/constants';
const logger = getLogger('monitoring:otel:OTelTracing');

/**
 * 追踪配置
 */
export interface OTelTracingConfig {
  serviceName: string;
  serviceVersion: string;
  enabled?: boolean;
  /** `activeSpans` 容量上限（P0-2；默认 5000，超限不再登记并限频告警） */
  maxActiveSpans?: number;
  /** span 存活审计阈值（默认 30min） */
  staleSpanMs?: number;
  /** 存活审计周期（默认 5min；0 ⇒ 关闭周期审计，测试用） */
  staleAuditIntervalMs?: number;
  /** 硬回收阈值（默认 staleSpanMs * 4）：超过该年龄的疑似泄漏 span 强制结束并移出 activeSpans */
  staleReapMs?: number;
}

/**
 * 追踪包装器选项
 */
export interface TraceWrapperOptions {
  name: string;
  attributes?: Record<string, string | number | boolean>;
  parentSpan?: Span;
}

/**
 * OpenTelemetry追踪系统
 */
export class OTelTracing {
  private tracer: Tracer;
  private config: OTelTracingConfig;
  private activeSpans: Map<string, Span> = new Map();
  /** 活跃 span 元信息（名称/开始时间；用于存活审计，避免动 `getActiveSpans()` 的返回类型） */
  private spanMeta: Map<string, { name: string; startedAt: number }> =
    new Map();
  private readonly maxActiveSpans: number;
  private readonly staleSpanMs: number;
  private readonly staleReapMs: number;
  private readonly staleAuditIntervalMs: number;
  private staleAuditTimer: ReturnType<typeof setInterval> | null = null;
  private lastOverflowWarnAt = 0;

  /**
   * 构造函数
   * @param config 追踪配置
   */
  constructor(config: OTelTracingConfig) {
    this.config = {
      enabled: true,
      ...config,
    };
    this.maxActiveSpans = config.maxActiveSpans ?? OTEL_MAX_ACTIVE_SPANS;
    this.staleSpanMs = config.staleSpanMs ?? OTEL_STALE_SPAN_MS;
    this.staleReapMs =
      typeof config.staleReapMs === 'number' &&
      config.staleReapMs > this.staleSpanMs
        ? config.staleReapMs
        : this.staleSpanMs * 4;
    this.staleAuditIntervalMs =
      config.staleAuditIntervalMs ?? OTEL_STALE_AUDIT_INTERVAL_MS;

    this.tracer = trace.getTracer(
      this.config.serviceName,
      this.config.serviceVersion
    );
  }

  /**
   * 开始一个Span
   * @param name Span名称
   * @param attributes Span属性
   * @param parentSpan 父Span（可选，用于建立父子关系）
   * @returns Span
   */
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>,
    parentSpan?: Span
  ): Span {
    let span: Span;

    if (parentSpan) {
      // 通过 Context 建立父子关系
      const parentCtx = trace.setSpan(context.active(), parentSpan);
      span = this.tracer.startSpan(name, { attributes }, parentCtx);
    } else {
      span = this.tracer.startSpan(name, { attributes });
    }

    const spanId = span.spanContext().spanId;
    this.ensureStaleAuditTimer();
    // P0-2：超限不再登记（span 仍正常导出）；限频告警，防止 Map 无界增长
    if (this.activeSpans.size >= this.maxActiveSpans) {
      this.warnActiveSpansOverflow(spanId);
      return span;
    }
    this.activeSpans.set(spanId, span);
    this.spanMeta.set(spanId, { name, startedAt: Date.now() });

    return span;
  }

  /**
   * 结束一个Span
   * @param span Span
   * @param status 状态
   * @param message 消息
   */
  endSpan(
    span: Span,
    status: SpanStatusCode = SpanStatusCode.UNSET,
    message?: string
  ): void {
    // UNSET（缺省）表示保留调用方已设置的 span 状态；
    // 显式传入 OK/ERROR 时才覆盖，避免收口时把 ERROR 抹成 OK。
    if (status === SpanStatusCode.ERROR && message) {
      span.setStatus({ code: status, message });
    } else if (status !== SpanStatusCode.UNSET) {
      span.setStatus({ code: status });
    }

    span.end();

    const spanId = span.spanContext().spanId;
    this.activeSpans.delete(spanId);
    this.spanMeta.delete(spanId);
  }

  /** 当前活跃 span 数（供运维/测试读取；O(1)） */
  getActiveSpanCount(): number {
    return this.activeSpans.size;
  }

  /**
   * 统计存活超过阈值的 span 数（**纯读**，不写日志/不回收；供稳定性指标 gauge 采样）。
   */
  countStaleSpans(now: number = Date.now()): number {
    let count = 0;
    for (const meta of this.spanMeta.values()) {
      if (now - meta.startedAt > this.staleSpanMs) count++;
    }
    return count;
  }

  /**
   * 审计存活超过阈值的 span（P0-2，**只读**：不强制结束，避免误伤长任务）。
   * @returns 命中数（同时按 5min 周期由内部定时器调用；`now` 供测试注入）
   */
  auditStaleSpans(now: number = Date.now()): number {
    const stale: Array<{ spanId: string; name: string; ageMs: number }> = [];
    for (const [spanId, meta] of this.spanMeta) {
      const ageMs = now - meta.startedAt;
      if (ageMs > this.staleSpanMs) {
        stale.push({ spanId, name: meta.name, ageMs });
      }
    }
    if (stale.length > 0) {
      logger.warn('otel:staleActiveSpans', {
        count: stale.length,
        total: this.activeSpans.size,
        staleSpanMs: this.staleSpanMs,
        sample: stale.slice(0, 5),
      });
    }
    return stale.length;
  }

  /**
   * 2026-12-26：硬回收超过 `staleReapMs` 的疑似泄漏 span。
   *
   * 只审计不回收会让 activeSpans 长期累积（真机 stale span 存活 6.5–26h）。
   * 正常长任务远低于该阈值；回收时记录 span 名与年龄供定位缺失的 endSpan。
   */
  reapStaleSpans(now: number = Date.now()): number {
    const reaped: Array<{ spanId: string; name: string; ageMs: number }> = [];
    for (const [spanId, meta] of this.spanMeta) {
      const ageMs = now - meta.startedAt;
      if (ageMs <= this.staleReapMs) continue;
      const span = this.activeSpans.get(spanId);
      try {
        span?.end();
      } catch {
        // @ignore-catch — 强制结束失败仍从登记表移除，避免永久占用
      }
      this.activeSpans.delete(spanId);
      this.spanMeta.delete(spanId);
      reaped.push({ spanId, name: meta.name, ageMs });
    }
    if (reaped.length > 0) {
      logger.warn('otel:reapedStaleSpans — 强制回收超龄活跃 span', {
        count: reaped.length,
        total: this.activeSpans.size,
        staleReapMs: this.staleReapMs,
        sample: reaped.slice(0, 5),
      });
    }
    return reaped.length;
  }

  /** 首次建 span 时惰性启动存活审计（`unref` ⇒ 不阻止进程退出） */
  private ensureStaleAuditTimer(): void {
    if (this.staleAuditTimer || this.staleAuditIntervalMs <= 0) return;
    this.staleAuditTimer = setInterval(() => {
      this.auditStaleSpans();
      this.reapStaleSpans();
    }, this.staleAuditIntervalMs);
    (
      this.staleAuditTimer as ReturnType<typeof setInterval> & {
        unref?: () => void;
      }
    ).unref?.();
  }

  /**
   * 停止存活审计定时器（进程退出 / 测试收尾；可重复调用）。
   *
   * 定时器本身已 `unref`（不阻止进程退出）；本入口是 `lint:unref` 要求的类内清理点。
   */
  stopStaleAudit(): void {
    if (!this.staleAuditTimer) return;
    clearInterval(this.staleAuditTimer);
    this.staleAuditTimer = null;
  }

  /** activeSpans 超限告警（限频，避免刷屏） */
  private warnActiveSpansOverflow(spanId: string): void {
    const now = Date.now();
    if (now - this.lastOverflowWarnAt < OTEL_OVERFLOW_WARN_INTERVAL_MS) {
      return;
    }
    this.lastOverflowWarnAt = now;
    logger.warn('otel:activeSpansOverflow', {
      max: this.maxActiveSpans,
      total: this.activeSpans.size,
      droppedSpanId: spanId,
    });
  }

  /**
   * 安全开启 span（2026-12-09，Kimi 复查 #3）。
   *
   * 可观测性**不得拖垮主流程**：SDK / exporter 初始化异常时返回 `undefined`，
   * 调用方通过 `endSpanSafe` 跳过收尾。与 `BaseChannelPlugin._startTracing` 同一防御标准。
   */
  startSpanSafe(
    name: string,
    attributes?: Record<string, string | number | boolean>,
    parentSpan?: Span
  ): Span | undefined {
    try {
      return this.startSpan(name, attributes, parentSpan);
    } catch {
      // @ignore-catch — OTel span 创建失败 ⇒ 观测降级（不影响主流程）
      return undefined;
    }
  }

  /** 安全结束 span：`undefined` / 已结束 / 收尾异常均不抛出。 */
  endSpanSafe(
    span: Span | undefined,
    status: SpanStatusCode = SpanStatusCode.UNSET,
    message?: string
  ): void {
    if (!span) return;
    try {
      this.endSpan(span, status, message);
    } catch {
      // @ignore-catch — OTel 收尾失败 ⇒ 观测降级（不影响主流程）
    }
  }

  /**
   * 统一 span 生命周期包装器（2026-12-09，P0-1）。
   *
   * 语义：安全开 span → 执行 → 成功 OK / 异常 ERROR 并重抛。
   * 任何 OTel 异常静默降级，**不得影响主流程**；新代码应优先使用本方法，
   * 禁止手写 `startSpan + try/catch + endSpan` 样板。
   */
  async withSpan<T>(
    name: string,
    attributes: Record<string, string | number | boolean> | undefined,
    fn: (span: Span | undefined) => Promise<T>
  ): Promise<T> {
    const span = this.startSpanSafe(name, attributes);
    try {
      const value = await fn(span);
      this.endSpanSafe(span, SpanStatusCode.OK);
      return value;
    } catch (err) {
      this.endSpanSafe(
        span,
        SpanStatusCode.ERROR,
        err instanceof Error ? err.message : String(err)
      );
      throw err;
    }
  }

  /**
   * 记录Span事件
   * @param span Span
   * @param name 事件名称
   * @param attributes 事件属性
   */
  recordEvent(
    span: Span,
    name: string,
    attributes?: Record<string, string | number | boolean>
  ): void {
    span.addEvent(name, attributes);
  }

  /**
   * 安全开 span；失败时返回 OTel **非录制 span**（`wrapSpanContext(INVALID_SPAN_CONTEXT)`）。
   *
   * 适用场景：需跨模块传递、类型要求 `Span` 非空的**长生命周期** span
   * （如 `chat.streamMessage` / `chat.executeTool.*` / `channel.routeMessage`）。
   * 普通请求请优先 `withSpan` 或 `startSpanSafe`。
   */
  startSpanOrNoop(
    name: string,
    attributes?: Record<string, string | number | boolean>,
    parentSpan?: Span
  ): Span {
    return (
      this.startSpanSafe(name, attributes, parentSpan) ??
      trace.wrapSpanContext(INVALID_SPAN_CONTEXT)
    );
  }

  /**
   * 记录Span错误（`span` 为 undefined ⇒ 观测降级，直接跳过）。
   */
  recordError(span: Span | undefined, error: Error): void {
    if (!span) return;
    try {
      span.recordException(error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error.message,
      });
    } catch {
      // @ignore-catch — 记录异常失败 ⇒ 观测降级（不影响主流程）
    }
  }

  /**
   * 获取当前活跃的Span
   * @returns 活跃的Span
   */
  getActiveSpan(): Span | undefined {
    return trace.getActiveSpan();
  }

  /**
   * 获取Tracer
   * @returns Tracer
   */
  getTracer(): Tracer {
    return this.tracer;
  }

  /**
   * 获取所有活跃的Span
   * @returns 活跃的Span映射
   */
  getActiveSpans(): Map<string, Span> {
    return new Map(this.activeSpans);
  }

  /**
   * 包装函数，自动创建和结束Span
   * @param options 选项
   * @param fn 要包装的函数
   * @returns 包装后的函数
   */
  wrap<T extends (...args: any[]) => any>(
    options: TraceWrapperOptions,
    fn: T
  ): (...args: Parameters<T>) => ReturnType<T> {
    return (...args: Parameters<T>): ReturnType<T> => {
      const span = this.startSpan(options.name, options.attributes);

      try {
        const result = fn(...args);

        if (result instanceof Promise) {
          return result
            .then((value) => {
              this.endSpan(span, SpanStatusCode.OK);
              return value;
            })
            .catch((error) => {
              this.recordError(
                span,
                error instanceof Error ? error : new Error(String(error))
              );
              this.endSpan(span, SpanStatusCode.ERROR);
              throw error;
            }) as ReturnType<T>;
        }

        this.endSpan(span, SpanStatusCode.OK);
        return result as Awaited<ReturnType<T>>;
      } catch (error) {
        this.recordError(
          span,
          error instanceof Error ? error : new Error(String(error))
        );
        this.endSpan(span, SpanStatusCode.ERROR);
        throw error;
      }
    };
  }

  /**
   * 异步包装函数，自动创建和结束Span
   * @param options 选项
   * @param fn 要包装的异步函数
   * @returns 包装后的异步函数
   */
  asyncWrap<T extends (...args: any[]) => Promise<unknown>>(
    options: TraceWrapperOptions,
    fn: T
  ): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>> {
    return async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> => {
      const span = this.startSpan(options.name, options.attributes);

      try {
        const result = await fn(...args);
        this.endSpan(span, SpanStatusCode.OK);
        return result as Awaited<ReturnType<T>>;
      } catch (error) {
        this.recordError(
          span,
          error instanceof Error ? error : new Error(String(error))
        );
        this.endSpan(span, SpanStatusCode.ERROR);
        throw error;
      }
    };
  }
}

/**
 * 全局追踪实例
 */
let otelTracing: OTelTracing | null = null;

/**
 * 获取追踪实例
 * @param config 追踪配置
 * @returns 追踪实例
 */
export function getOTelTracing(config?: OTelTracingConfig): OTelTracing {
  if (!otelTracing) {
    otelTracing = new OTelTracing(
      config || {
        serviceName: 'py-app',
        serviceVersion: APP_VERSION,
      }
    );
  }
  return otelTracing;
}

/**
 * 创建追踪实例
 * @param config 追踪配置
 * @returns 追踪实例
 */
export function createOTelTracing(config: OTelTracingConfig): OTelTracing {
  return new OTelTracing(config);
}
