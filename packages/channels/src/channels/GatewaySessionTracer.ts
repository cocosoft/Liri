/**
 * SessionTracing 网关层适配器
 * 对标平安科技：将 Session Span 打通到 Gateway 层
 * 端到端追踪消息从入站到出站
 *
 * 2026-12-09：span 改为**真实 OTel span**（此前仅落 `SessionSpanTracer` 内存环形缓冲
 * ⇒ 不导出、且 `gateway.inbound` 永不结束）。`endInboundTrace` 负责收尾。
 */
// 2026-10-01 D-206（子批 D，`channels -> ai` 倒挂收口，2 条边之一）：原静态导入 app 层
// `@modules/ai` ⇒ 改**相对直连 core 模块根**（该实现零项目依赖，已下沉 core；app 层原址转出）。
import type { SessionSpanContext } from '@openliri/kernel/SessionSpanTracer.js';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { SpanStatusCode, type Span } from '@opentelemetry/api';
import type { ChannelId, MessageContext } from './types/IChannel';

/**
 * 网关追踪配置
 */
export interface GatewayTraceConfig {
  enabled: boolean;
  traceInboundMessages: boolean;
  traceOutboundMessages: boolean;
  traceAgentExecution: boolean;
  traceToolExecution: boolean;
}

/**
 * 默认配置
 */
const DEFAULT_CONFIG: GatewayTraceConfig = {
  enabled: true,
  traceInboundMessages: true,
  traceOutboundMessages: true,
  traceAgentExecution: true,
  traceToolExecution: true,
};

/**
 * 网关消息追踪记录
 */
export interface GatewayTraceRecord {
  traceId: string;
  spanId: string;
  phase: 'inbound' | 'processing' | 'agent' | 'tool' | 'outbound';
  channelId?: ChannelId;
  messageId?: string;
  contentLength: number;
  startTime: number;
  endTime: number | null;
  status: 'ok' | 'error';
  error?: string;
}

/**
 * Gateway Session 追踪器
 */
export class GatewaySessionTracer {
  private config: GatewayTraceConfig;
  private traceRecords: GatewayTraceRecord[] = [];
  private maxRecords: number = 1000;
  /**
   * 活跃 span（spanId → OTel Span）。
   * 2026-12-09：此前 span 只写入 `SessionSpanTracer` 的内存环形缓冲（不导出、且
   * `gateway.inbound` 因 `endInboundTrace` 无调用点而**永不结束**）⇒ 伪 span。
   * 现改为真实 OTel span，由 `endInboundTrace` 收尾。
   */
  private otelSpans: Map<string, Span> = new Map();

  constructor(config?: Partial<GatewayTraceConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 追踪入站消息
   * @param context 消息上下文
   * @param contentLength 内容长度
   * @returns Span 上下文 + 追踪记录
   */
  traceInbound(
    context: MessageContext,
    contentLength: number
  ): { spanContext: SessionSpanContext; record: GatewayTraceRecord } {
    const empty = () => ({
      spanContext: { traceId: '', spanId: '', isSampled: false },
      record: {
        traceId: '',
        spanId: '',
        phase: 'inbound' as const,
        channelId: context.channelId,
        messageId: context.messageId,
        contentLength,
        startTime: Date.now(),
        endTime: null,
        status: 'ok' as const,
      },
    });

    if (!this.config.enabled || !this.config.traceInboundMessages) {
      return empty();
    }

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('gateway.inbound', {
      'channel.name': context.channelId,
      'channel.platform': context.channelId,
      'message.id': context.messageId,
      'message.content_length': contentLength,
    });
    // 观测降级：span 创建失败 ⇒ 返回未采样上下文，不影响路由主流程
    if (!span) return empty();
    const otelContext = span.spanContext();
    this.otelSpans.set(otelContext.spanId, span);

    // 与既有语义一致：入站 span 恒采样（真实导出由 OTel exporter 决定）
    const spanContext: SessionSpanContext = {
      traceId: otelContext.traceId,
      spanId: otelContext.spanId,
      isSampled: true,
    };

    const record: GatewayTraceRecord = {
      traceId: spanContext.traceId,
      spanId: spanContext.spanId,
      phase: 'inbound',
      channelId: context.channelId,
      messageId: context.messageId,
      contentLength,
      startTime: Date.now(),
      endTime: null,
      status: 'ok',
    };

    this.addRecord(record);

    return { spanContext, record };
  }

  /**
   * 追踪 Agent 处理阶段
   *
   * @deprecated 全仓零调用点；且模型阶段已有 `llm.provider.*` / chat 链路 span 覆盖。
   * 实现改为在父 span 上追加事件（不再新建**永不结束**的子 span，避免再造伪 span）。
   *
   * **P1-4 死面决策（2026-12-09）**：**不接线** —— Agent/工具阶段发生在 app 层
   * （`chat.executeTool.*` / `llm.chat*`），网关层拿不到真实的模型名/工具名，
   * 强行接线只会产生与下游重复且属性失真的 span。按 `code-deletion.md` CD07，
   * channels 属关键域，不能仅凭“零静态引用”删除 ⇒ **保留为父 span 事件 API**，
   * 观察期至 **2027-03-09**；届时若仍无运行时消费者，再按 CD01–CD06 评估移除。
   * @return 原父上下文（不再产生新 span）
   */
  traceAgentPhase(
    parentContext: SessionSpanContext,
    model: string,
    agentName?: string
  ): SessionSpanContext {
    if (
      !this.config.enabled ||
      !parentContext.isSampled ||
      !this.config.traceAgentExecution
    ) {
      return parentContext;
    }

    this.otelSpans.get(parentContext.spanId)?.addEvent('gateway.agent.phase', {
      'Liri.model': model,
      'Liri.agent': agentName || 'default',
    });

    return parentContext;
  }

  /**
   * 追踪工具执行阶段
   *
   * @deprecated 全仓零调用点；工具阶段已有 `chat.executeTool.*` span 覆盖。
   * 实现改为在父 span 上追加事件（不新建子 span，避免悬空）。
   *
   * **P1-4 死面决策（2026-12-09）**：同 `traceAgentPhase` —— 不接线，保留至
   * **2027-03-09** 观察期结束，再按 `code-deletion.md` 六步核查决定是否移除。
   * @return 原父上下文（不再产生新 span）
   */
  traceToolPhase(
    parentContext: SessionSpanContext,
    toolName: string
  ): SessionSpanContext {
    if (
      !this.config.enabled ||
      !parentContext.isSampled ||
      !this.config.traceToolExecution
    ) {
      return parentContext;
    }

    this.otelSpans
      .get(parentContext.spanId)
      ?.addEvent('gateway.tool.phase', { 'tool.name': toolName });

    return parentContext;
  }

  /**
   * 追踪出站消息
   * @param parentContext 父 Span 上下文
   * @param channelId 渠道 ID
   * @param contentLength 内容长度
   */
  traceOutbound(
    parentContext: SessionSpanContext,
    channelId: ChannelId,
    contentLength: number
  ): void {
    if (
      !this.config.enabled ||
      !parentContext.isSampled ||
      !this.config.traceOutboundMessages
    ) {
      return;
    }

    const otel = getOTelTracing();
    const parentSpan = this.otelSpans.get(parentContext.spanId);
    const span = otel.startSpanSafe(
      'gateway.outbound',
      {
        'channel.name': channelId,
        'output.content_length': contentLength,
      },
      parentSpan
    );
    if (!span) return; // 观测降级：不产生出站记录
    otel.endSpanSafe(span, SpanStatusCode.OK);

    const record: GatewayTraceRecord = {
      traceId: parentContext.traceId,
      spanId: span.spanContext().spanId,
      phase: 'outbound',
      channelId,
      contentLength,
      startTime: Date.now(),
      endTime: Date.now(),
      status: 'ok',
    };

    this.addRecord(record);
  }

  /**
   * 结束本 tracer 创建的 span（当前用于入站 `gateway.inbound` 的整体收尾）
   * @param spanContext Span 上下文
   * @param error 错误信息
   */
  endInboundTrace(spanContext: SessionSpanContext, error?: string): void {
    if (!this.config.enabled || !spanContext.isSampled) return;

    const span = this.otelSpans.get(spanContext.spanId);
    if (span) {
      getOTelTracing().endSpanSafe(
        span,
        error ? SpanStatusCode.ERROR : SpanStatusCode.OK,
        error
      );
      this.otelSpans.delete(spanContext.spanId);
    }

    const record = this.traceRecords.find(
      (r) => r.spanId === spanContext.spanId
    );
    if (record) {
      record.endTime = Date.now();
      record.status = error ? 'error' : 'ok';
      record.error = error;
    }
  }

  /**
   * 获取端到端延迟统计
   * @returns 延迟统计
   */
  getLatencyStats(): {
    avgInboundMs: number;
    avgProcessingMs: number;
    avgOutboundMs: number;
    avgTotalMs: number;
  } {
    const inboundRecords = this.traceRecords.filter(
      (r) => r.phase === 'inbound' && r.endTime
    );
    const outboundRecords = this.traceRecords.filter(
      (r) => r.phase === 'outbound' && r.endTime
    );

    const avgInbound =
      inboundRecords.length > 0
        ? inboundRecords.reduce((s, r) => s + (r.endTime! - r.startTime), 0) /
          inboundRecords.length
        : 0;

    const avgOutbound =
      outboundRecords.length > 0
        ? outboundRecords.reduce((s, r) => s + (r.endTime! - r.startTime), 0) /
          outboundRecords.length
        : 0;

    return {
      avgInboundMs: Math.round(avgInbound),
      avgProcessingMs: 0,
      avgOutboundMs: Math.round(avgOutbound),
      avgTotalMs: Math.round(avgInbound + avgOutbound),
    };
  }

  /**
   * 获取追踪记录
   */
  getRecords(limit?: number): GatewayTraceRecord[] {
    const sorted = [...this.traceRecords].sort(
      (a, b) => b.startTime - a.startTime
    );

    return limit ? sorted.slice(0, limit) : sorted;
  }

  /**
   * 添加记录
   */
  private addRecord(record: GatewayTraceRecord): void {
    this.traceRecords.push(record);

    if (this.traceRecords.length > this.maxRecords) {
      this.traceRecords = this.traceRecords.slice(-this.maxRecords);
    }
  }

  /**
   * 清除记录
   */
  clear(): void {
    this.traceRecords = [];
  }

  /**
   * 更新配置
   */
  updateConfig(config: Partial<GatewayTraceConfig>): void {
    this.config = { ...this.config, ...config };
  }
}

/**
 * 全局 Gateway 追踪器
 */
let globalGatewayTracer: GatewaySessionTracer | null = null;

/**
 * 获取全局 Gateway Session 追踪器
 */
export function getGatewaySessionTracer(): GatewaySessionTracer {
  if (!globalGatewayTracer) {
    globalGatewayTracer = new GatewaySessionTracer();
  }

  return globalGatewayTracer;
}
