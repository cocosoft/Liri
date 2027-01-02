/**
 * OpenTelemetry  instrumentation 配置
 */

import {
  DiagLogLevel,
  diag,
  metrics,
  trace,
  context,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  envDetector,
  hostDetector,
  osDetector,
  resourceFromAttributes,
} from '@opentelemetry/resources';

import {
  ConsoleMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  TraceIdRatioBasedSampler,
  type SpanExporter,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import { ExportResultCode } from '@opentelemetry/core';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  SEMRESATTRS_HOST_ARCH,
} from '@opentelemetry/semantic-conventions';
import { HttpsProxyAgent } from 'https-proxy-agent';

import { getPlatform, getWslVersion } from '@openliri/infra/utils/platform';
import { isEnvTruthy } from '@openliri/infra/utils/envUtils';
import { getProxyUrl, shouldBypassProxy } from '@openliri/infra/utils/proxy';
import { getCACertificates } from '@openliri/infra/utils/caCerts';
import { getMTLSConfig } from '@openliri/infra/utils/mtls';
import { errorMessage } from '@openliri/infra/error/utils';
import { logForDebugging } from '@openliri/infra/utils/debug';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { getRuntimeConfig } from '@openliri/infra/config';

import { getLogger } from './index';
const logger = getLogger('monitoring:instrumentation');

const DEFAULT_METRICS_EXPORT_INTERVAL_MS = 60000;
const DEFAULT_TRACES_EXPORT_INTERVAL_MS = 5000;

class TelemetryTimeoutError extends AppError {
  constructor(message: string) {
    super(message, ErrorCategory.OPERATION, ErrorSeverity.LOW);
    this.name = 'TelemetryTimeoutError';
  }
}

function telemetryTimeout(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(
      (rej: (e: Error) => void, msg: string) =>
        rej(new TelemetryTimeoutError(msg)),
      ms,
      reject,
      message
    ).unref();
  });
}

export function bootstrapTelemetry() {
  // 上下文传播底座（基础设施专项 §6-#6）：`@opentelemetry/api` 默认 ContextManager
  // 是 **noop** —— `context.with()` 直接执行，`context.active()` 永远没有 span。
  // 后果：出站 `traceparent` 注入拿不到父 span、`traceContextExtractor` 永远提取到
  // ROOT_CONTEXT（跨进程链路为空）。注册 AsyncLocalStorage 实现后，活动 span 才能
  // 跨 await 边界传播。
  const asyncHooksContextManager = new AsyncLocalStorageContextManager();
  asyncHooksContextManager.enable();
  context.setGlobalContextManager(asyncHooksContextManager);

  if (getRuntimeConfig<string>('runtime.userType') === 'ant') {
    // Read from ANT_ prefixed variables that are defined at build time
    const antMetricsExporter = getRuntimeConfig<string>('antOtel.metricsExporter');
    if (antMetricsExporter) {
      process.env.OTEL_METRICS_EXPORTER = antMetricsExporter;
    }
    const antLogsExporter = getRuntimeConfig<string>('antOtel.logsExporter');
    if (antLogsExporter) {
      process.env.OTEL_LOGS_EXPORTER = antLogsExporter;
    }
    const antTracesExporter = getRuntimeConfig<string>('antOtel.tracesExporter');
    if (antTracesExporter) {
      process.env.OTEL_TRACES_EXPORTER = antTracesExporter;
    }
    const antOtlpProtocol = getRuntimeConfig<string>('antOtel.exporterOtlpProtocol');
    if (antOtlpProtocol) {
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = antOtlpProtocol;
    }
    const antOtlpEndpoint = getRuntimeConfig<string>('antOtel.exporterOtlpEndpoint');
    if (antOtlpEndpoint) {
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = antOtlpEndpoint;
    }
    const antOtlpHeaders = getRuntimeConfig<string>('antOtel.exporterOtlpHeaders');
    if (antOtlpHeaders) {
      process.env.OTEL_EXPORTER_OTLP_HEADERS = antOtlpHeaders;
    }
  }

  // Set default tempoality to 'delta' because it's the more sane default
  if (!getRuntimeConfig<string>('otel.exporterOtlpMetricsTemporalityPreference')) {
    process.env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE = 'delta';
  }
}

// Per OTEL spec, "none" means "no automatically configured exporter for this signal".
export function parseExporterTypes(value: string | undefined): string[] {
  return (value || '')
    .trim()
    .split(',')
    .filter(Boolean)
    .map((t) => t.trim())
    .filter((t) => t !== 'none');
}

async function getOtlpReaders() {
  const exporterTypes = parseExporterTypes(
    getRuntimeConfig<string>('otel.metricsExporter') ?? ''
  );
  const exportInterval = parseInt(
    getRuntimeConfig<string>('otel.metricExportInterval') ||
      DEFAULT_METRICS_EXPORT_INTERVAL_MS.toString(),
    10
  );

  const exporters = [];
  for (const exporterType of exporterTypes) {
    if (exporterType === 'console') {
      // Custom console exporter that shows resource attributes
      const consoleExporter = new ConsoleMetricExporter();
      const originalExport = consoleExporter.export.bind(consoleExporter);

      consoleExporter.export = (metrics, callback) => {
        // Log resource attributes once at the start
        if (metrics.resource && metrics.resource.attributes) {
          logForDebugging('\n=== Resource Attributes ===');
          logForDebugging(JSON.stringify(metrics.resource.attributes));
          logForDebugging('===========================\n');
        }

        return originalExport(metrics, callback);
      };

      exporters.push(consoleExporter);
    } else if (exporterType === 'otlp') {
      const protocol =
        getRuntimeConfig<string>('otel.exporterOtlpMetricsProtocol')?.trim() ||
        getRuntimeConfig<string>('otel.exporterOtlpProtocol')?.trim();

      const httpConfig = getOTLPExporterConfig();

      switch (protocol) {
        case 'http/json': {
          const { OTLPMetricExporter } =
            await import('@opentelemetry/exporter-metrics-otlp-http');
          exporters.push(new OTLPMetricExporter(httpConfig));
          break;
        }
        case 'http/protobuf': {
          const { OTLPMetricExporter } =
            await import('@opentelemetry/exporter-metrics-otlp-proto');
          exporters.push(new OTLPMetricExporter(httpConfig));
          break;
        }
        default:
          throw new AppError(
            `Unknown protocol set in OTEL_EXPORTER_OTLP_METRICS_PROTOCOL or OTEL_EXPORTER_OTLP_PROTOCOL env var: ${protocol}`,
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            '1000'
          );
      }
    } else {
      throw new AppError(
        `Unknown exporter type set in OTEL_EXPORTER_OTLP_METRICS_PROTOCOL or OTEL_EXPORTER_OTLP_PROTOCOL env var: ${exporterType}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  return exporters.map((exporter) => {
    if ('export' in exporter) {
      return new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: exportInterval,
      });
    }
    return exporter;
  });
}

async function getOtlpTraceExporters() {
  const exporterTypes = parseExporterTypes(process.env.OTEL_TRACES_EXPORTER);

  const exporters = [];
  for (const exporterType of exporterTypes) {
    if (exporterType === 'console') {
      exporters.push(new ConsoleSpanExporter());
    } else if (exporterType === 'otlp') {
      const protocol =
        getRuntimeConfig<string>('otel.exporterOtlpTracesProtocol')?.trim() ||
        getRuntimeConfig<string>('otel.exporterOtlpProtocol')?.trim();

      const httpConfig = getOTLPExporterConfig();

      switch (protocol) {
        case 'http/json': {
          const { OTLPTraceExporter } =
            await import('@opentelemetry/exporter-trace-otlp-http');
          exporters.push(new OTLPTraceExporter(httpConfig));
          break;
        }
        case 'http/protobuf': {
          const { OTLPTraceExporter } =
            await import('@opentelemetry/exporter-trace-otlp-proto');
          exporters.push(new OTLPTraceExporter(httpConfig));
          break;
        }
        default:
          throw new AppError(
            `Unknown protocol set in OTEL_EXPORTER_OTLP_TRACES_PROTOCOL or OTEL_EXPORTER_OTLP_PROTOCOL env var: ${protocol}`,
            ErrorCategory.EXECUTION,
            ErrorSeverity.HIGH,
            '1000'
          );
      }
    } else {
      throw new AppError(
        `Unknown exporter type set in OTEL_TRACES_EXPORTER env var: ${exporterType}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  return exporters;
}

export function isTelemetryEnabled() {
  const envValue = getRuntimeConfig<string>('monitoring.enableTelemetry');
  if (envValue !== undefined) {
    return isEnvTruthy(envValue);
  }
  // P1-2.4: 默认启用在 production 环境，开发环境默认关闭
  return process.env.NODE_ENV === 'production';
}

/**
 * BUG 修复: 文件 Span 导出器 — 将 spans 持久化到 JSONL 文件，供跨进程链路追踪。
 * 保存路径: ~/.pyapp/data/otel-traces/{date}.jsonl
 */
class FileSpanExporter implements SpanExporter {
  private dir: string;

  constructor() {
    const { join } = require('path');
    const { resolveDataDir } = require('@openliri/infra/environment');
    this.dir = join(resolveDataDir(), 'otel-traces');
    const { mkdirSync } = require('fs');
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      /* 忽略 */
    }
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: { code: ExportResultCode }) => void
  ): void {
    try {
      const { appendFileSync } = require('fs');
      const { join } = require('path');
      const today = new Date().toISOString().slice(0, 10);
      for (const span of spans) {
        appendFileSync(
          join(this.dir, `${today}.jsonl`),
          JSON.stringify({
            traceId: span.spanContext().traceId,
            spanId: span.spanContext().spanId,
            parentSpanId: span.parentSpanContext?.spanId,
            name: span.name,
            kind: span.kind,
            startTime: span.startTime,
            endTime: span.endTime,
            status: span.status,
            attributes: span.attributes,
            events: span.events,
          }) + '\n',
          'utf-8'
        );
      }
      resultCallback({ code: ExportResultCode.SUCCESS });
    } catch {
      resultCallback({ code: ExportResultCode.FAILED });
    }
  }

  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

function parseOtelHeadersEnvVar(): Record<string, string> {
  const headers: Record<string, string> = {};
  const envHeaders = getRuntimeConfig<string>('otel.exporterOtlpHeaders');
  if (envHeaders) {
    for (const pair of envHeaders.split(',')) {
      const [key, ...valueParts] = pair.split('=');
      if (key && valueParts.length > 0) {
        headers[key.trim()] = valueParts.join('=').trim();
      }
    }
  }
  return headers;
}

/**
 * Get configuration for OTLP exporters including:
 * - HTTP agent options (proxy, mTLS)
 * - Dynamic headers via otelHeadersHelper or static headers from env var
 */
function getOTLPExporterConfig() {
  const proxyUrl = getProxyUrl();
  const mtlsConfig = getMTLSConfig();

  // Build base config
  const config: Record<string, unknown> = {};

  // Parse static headers from env var once (doesn't change at runtime)
  const staticHeaders = parseOtelHeadersEnvVar();

  if (Object.keys(staticHeaders).length > 0) {
    config.headers = async (): Promise<Record<string, string>> => staticHeaders;
  }

  // Check if we should bypass proxy for OTEL endpoint
  const otelEndpoint = getRuntimeConfig<string>('otel.exporterOtlpEndpoint');
  if (!proxyUrl || (otelEndpoint && shouldBypassProxy(otelEndpoint))) {
    // No proxy configured or OTEL endpoint should bypass proxy
    const caCerts = getCACertificates();
    if (mtlsConfig || caCerts) {
      config.httpAgentOptions = {
        ...mtlsConfig,
        ...(caCerts && { ca: caCerts }),
      };
    }
    return config;
  }

  // Return an HttpAgentFactory function that creates our proxy agent
  const caCerts = getCACertificates();
  const agentFactory = (_protocol: string) => {
    // Create and return the proxy agent with mTLS and CA cert config
    const proxyAgent =
      mtlsConfig || caCerts
        ? new HttpsProxyAgent(proxyUrl, {
            ...(mtlsConfig && {
              cert: mtlsConfig.cert,
              key: mtlsConfig.key,
              passphrase: mtlsConfig.passphrase,
            }),
            ...(caCerts && { ca: caCerts }),
          })
        : new HttpsProxyAgent(proxyUrl);

    return proxyAgent;
  };

  config.httpAgentOptions = agentFactory;
  return config;
}

/**
 * Initialize OpenTelemetry telemetry
 */
export async function initializeTelemetry() {
  bootstrapTelemetry();

  // Set up diagnostic logger
  diag.setLogger(
    {
      error: (message, ...args) => logForDebugging(message, { level: 'error' }),
      warn: (message, ...args) => logForDebugging(message, { level: 'warn' }),
      info: (message, ...args) => logForDebugging(message, { level: 'info' }),
      debug: (message, ...args) => logForDebugging(message, { level: 'debug' }),
      verbose: (message, ...args) =>
        logForDebugging(message, { level: 'debug' }),
    },
    DiagLogLevel.ERROR
  );

  const readers = [];

  // Add customer exporters (if enabled)
  const telemetryEnabled = isTelemetryEnabled();
  logForDebugging(
    `[3P telemetry] isTelemetryEnabled=${telemetryEnabled} (Liri_ENABLE_TELEMETRY=${getRuntimeConfig<string>('monitoring.enableTelemetry')})`
  );
  if (telemetryEnabled) {
    readers.push(...(await getOtlpReaders()));
  }

  // Create base resource with service attributes
  const platform = getPlatform();
  const baseAttributes: Record<string, string> = {
    [ATTR_SERVICE_NAME]: 'py-app',
    [ATTR_SERVICE_VERSION]: '1.0.0',
  };

  // Add WSL-specific attributes if running on WSL
  if (platform === 'wsl') {
    const wslVersion = getWslVersion();
    if (wslVersion) {
      baseAttributes['wsl.version'] = wslVersion;
    }
  }

  const baseResource = resourceFromAttributes(baseAttributes);

  // Use OpenTelemetry detectors
  const osResource = resourceFromAttributes(
    osDetector.detect().attributes || {}
  );

  // Extract only host.arch from hostDetector
  const hostDetected = hostDetector.detect();
  const hostArchAttributes = hostDetected.attributes?.[SEMRESATTRS_HOST_ARCH]
    ? {
        [SEMRESATTRS_HOST_ARCH]: hostDetected.attributes[SEMRESATTRS_HOST_ARCH],
      }
    : {};
  const hostArchResource = resourceFromAttributes(hostArchAttributes);

  const envResource = resourceFromAttributes(
    envDetector.detect().attributes || {}
  );

  // Merge resources - later resources take precedence
  const resource = baseResource
    .merge(osResource)
    .merge(hostArchResource)
    .merge(envResource);

  const meterProvider = new MeterProvider({
    resource,
    views: [],
    readers,
  });

  // 注册 MeterProvider 到全局，否则 OTelMetrics 使用 no-op Meter
  metrics.setGlobalMeterProvider(meterProvider);

  // 'beforeExit' is emitted when Node.js empties its event loop and has no additional work to schedule.
  process.on('beforeExit', async () => {
    // Flush traces - they use BatchSpanProcessor which needs explicit flush
    const tracerProvider = trace.getTracerProvider();
    await (tracerProvider as any)?.forceFlush?.();
  });

  process.on('exit', () => {
    // Final attempt to flush traces
    void (trace.getTracerProvider() as any)?.forceFlush?.();
  });

  // TracerProvider：**默认仅落盘**（`FileSpanExporter`）。
  //
  // R17（2026-10-09，台账 L-15 追加）：原实现把 `ConsoleSpanExporter` **无条件**挂在默认
  // provider 上 ⇒ 每个 span 被序列化为多行 JSON 打到 stdout（`BatchSpanProcessor` 每 5s 刷新、
  // 采样默认 1.0 = 全部 span）⇒ 实测污染 CLI/REPL 输出（本机复现：一次启动即 6 段原始 span 转储），
  // 且属**主线程序列化 + stdout I/O 成本**（正是 R17 关切的开销面）。
  // 而"确保跨进程链路追踪数据落盘"的原始意图由 `FileSpanExporter` 已满足
  // ⇒ Console 改为**显式 opt-in**（`OTEL_TRACES_EXPORTER` 含 `console`）。
  {
    const spanExporters: SpanExporter[] = [new FileSpanExporter()];

    // 显式配置的导出器总是生效（`console` / `otlp`）。
    // 方案 B（2026-08-20）原仅对 `otlp` 解耦总门控，`console` 在开发环境会被**静默忽略**
    // ⇒ 此处按"任一显式配置"解耦（显式配置表达明确意图，如本地接 Jaeger / 临时打印 span）。
    const explicitTraceTypes = parseExporterTypes(
      getRuntimeConfig<string>('otel.tracesExporter')
    );
    if (telemetryEnabled || explicitTraceTypes.length > 0) {
      const extraExporters = await getOtlpTraceExporters();
      spanExporters.push(...extraExporters);
    }

    const spanProcessors = spanExporters.map(
      (exporter) =>
        new BatchSpanProcessor(exporter, {
          scheduledDelayMillis: parseInt(
            getRuntimeConfig<string>('otel.tracesExportInterval') ||
              DEFAULT_TRACES_EXPORT_INTERVAL_MS.toString()
          ),
        })
    );

    const samplingRate = parseFloat(
      getRuntimeConfig<string>('monitoring.otelSamplingRate') || '1.0'
    );
    const sampler = new TraceIdRatioBasedSampler(samplingRate);

    const tracerProvider = new BasicTracerProvider({
      resource,
      spanProcessors,
      sampler,
    });

    trace.setGlobalTracerProvider(tracerProvider);
  }

  return {
    meterProvider,
    getMeter: (name: string, version: string) =>
      meterProvider.getMeter(name, version),
    getTracer: (name: string, version: string) =>
      trace.getTracer(name, version),
  };
}

/**
 * Flush all pending telemetry data immediately.
 */
export async function flushTelemetry(): Promise<void> {
  const meterProvider = (global as any).meterProvider;
  if (!meterProvider) {
    return;
  }

  const timeoutMs = parseInt(
    getRuntimeConfig<string>('monitoring.otelFlushTimeoutMs') || '5000'
  );

  try {
    const flushPromises = [meterProvider.forceFlush()];
    const tracerProvider = trace.getTracerProvider();
    if (tracerProvider) {
      flushPromises.push((tracerProvider as any).forceFlush());
    }

    await Promise.race([
      Promise.all(flushPromises),
      telemetryTimeout(timeoutMs, 'OpenTelemetry flush timeout'),
    ]);

    logForDebugging('Telemetry flushed successfully');
  } catch (error) {
    if (error instanceof TelemetryTimeoutError) {
      logForDebugging(
        `Telemetry flush timed out after ${timeoutMs}ms. Some metrics may not be exported.`,
        { level: 'warn' }
      );
    } else {
      logForDebugging(`Telemetry flush failed: ${errorMessage(error)}`, {
        level: 'error',
      });
    }
    // Don't throw - allow logout to continue even if flush fails
  }
}
