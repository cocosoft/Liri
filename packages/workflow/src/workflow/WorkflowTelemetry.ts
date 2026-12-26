// MIT License
// Copyright (c) 2026 190615273@qq.com
/**
 * 工作流可观测性（Phase 3 Task 3-2，2026-12-26）
 *
 * 复用既有 OTel 追踪与 `MetricsService`（不新建指标体系，CS01）：
 * - span：`workflow.run` / `workflow.step`
 * - 指标：`workflow.runs_total` / `workflow.run_duration_ms` /
 *   `workflow.steps_total` / `workflow.step_duration_ms`
 *
 * 观测失败绝不拖垮主流程：所有失败静默降级并只留 debug 日志。
 */
import { SpanStatusCode, type Span } from "@opentelemetry/api";
import { getLogger } from "@openliri/kernel/loggerFacade.js";
import {
  getMetricsService,
  getOTelTracing,
  type CounterMetric,
  type HistogramMetric,
} from "@openliri/infra/monitoring";

const logger = getLogger("workflow:telemetry");

/** 指标名（单一事实源，测试与观测面板引用同一组常量） */
export const WORKFLOW_METRICS = {
  runsTotal: "workflow.runs_total",
  runDurationMs: "workflow.run_duration_ms",
  stepsTotal: "workflow.steps_total",
  stepDurationMs: "workflow.step_duration_ms",
} as const;

export interface WorkflowRunSpanStart {
  workflow: string;
  providerId: string;
  runId: string;
}

export interface WorkflowRunSpanFinish {
  stopReason: string;
  durationMs: number;
  completedSteps: number;
  failedStep?: string;
  error?: string;
}

function getOrCreateCounter(
  name: string,
  labels: Record<string, string>,
  description: string,
): CounterMetric {
  const service = getMetricsService();
  const existing = service.getMetric(name, labels) as CounterMetric | undefined;
  if (existing) return existing;
  return service.createCounter({ name, labels, description });
}

function getOrCreateHistogram(
  name: string,
  labels: Record<string, string>,
  description: string,
): HistogramMetric {
  const service = getMetricsService();
  const existing = service.getMetric(name, labels) as
    | HistogramMetric
    | undefined;
  if (existing) return existing;
  return service.createHistogram({ name, labels, description });
}

/** 开始一次 run 的 span（即返回句柄用于收尾；span 创建失败 ⇒ 观测降级） */
export function startWorkflowRunTelemetry(start: WorkflowRunSpanStart): {
  finish: (info: WorkflowRunSpanFinish) => void;
} {
  let span: Span | undefined;
  try {
    span = getOTelTracing().startSpanSafe("workflow.run", {
      "workflow.name": start.workflow,
      "workflow.provider_id": start.providerId,
      "workflow.run_id": start.runId,
    });
  } catch {
    // @ignore-catch — 追踪初始化失败 ⇒ 观测降级，不影响执行
    span = undefined;
  }

  return {
    finish: (info) => {
      try {
        recordWorkflowRunMetrics(start, info);
      } catch (error) {
        logger.debug("工作流 run 指标记录失败（已忽略）", {
          error: String(error),
        });
      }
      if (!span) return;
      try {
        span.setAttribute("workflow.stop_reason", info.stopReason);
        span.setAttribute("workflow.duration_ms", Math.max(0, info.durationMs));
        span.setAttribute(
          "workflow.completed_steps",
          Math.max(0, info.completedSteps),
        );
        if (info.failedStep) {
          span.setAttribute("workflow.failed_step", info.failedStep);
        }
        if (info.error) {
          span.setAttribute("workflow.error", info.error);
        }
        getOTelTracing().endSpanSafe(
          span,
          info.stopReason === "error"
            ? SpanStatusCode.ERROR
            : SpanStatusCode.OK,
          info.error,
        );
      } catch {
        // @ignore-catch — span 收尾失败 ⇒ 观测降级，不影响主流程
      }
    },
  };
}

/** 记录 run 级指标（导出以便纯函数/测试直接断言） */
export function recordWorkflowRunMetrics(
  start: WorkflowRunSpanStart,
  info: WorkflowRunSpanFinish,
): void {
  const durationMs = Math.max(0, info.durationMs);
  getOrCreateCounter(
    WORKFLOW_METRICS.runsTotal,
    {
      workflow: start.workflow,
      providerId: start.providerId,
      stopReason: info.stopReason,
    },
    "工作流运行次数（按工作流/Provider/停止原因）",
  ).inc(1);
  getOrCreateHistogram(
    WORKFLOW_METRICS.runDurationMs,
    { workflow: start.workflow, providerId: start.providerId },
    "工作流运行耗时（ms）",
  ).observe(durationMs);
}

export interface WorkflowStepSpanStart {
  workflow?: string;
  runId: string;
  stepId: string;
  tool: string;
}

/** 步骤观测句柄（不暴露 OTel Span 类型，调用方只需传递） */
export interface WorkflowStepTelemetryHandle {
  span?: Span;
  workflow: string;
  runId: string;
  stepId: string;
}

export interface WorkflowStepSpanFinish {
  outcome: string;
  durationMs: number;
  /** 是否由账本在 close() 时强制合成结算 */
  synthesized?: boolean;
}

/** 开始一步的 span（配对结束由 `finishWorkflowStepTelemetry` 负责） */
export function startWorkflowStepTelemetry(
  start: WorkflowStepSpanStart,
): WorkflowStepTelemetryHandle {
  const workflow = start.workflow ?? "unknown";
  let span: Span | undefined;
  try {
    span = getOTelTracing().startSpanSafe("workflow.step", {
      "workflow.name": workflow,
      "workflow.run_id": start.runId,
      "workflow.step_id": start.stepId,
      "workflow.step_tool": start.tool,
    });
  } catch {
    // @ignore-catch — 追踪初始化失败 ⇒ 观测降级
    span = undefined;
  }
  return { span, workflow, runId: start.runId, stepId: start.stepId };
}

/** 结束步骤 span 并记录步骤指标 */
export function finishWorkflowStepTelemetry(
  handle: WorkflowStepTelemetryHandle,
  finish: WorkflowStepSpanFinish,
): void {
  const durationMs = Math.max(0, finish.durationMs);
  const synthesized = finish.synthesized === true;
  try {
    getOrCreateCounter(
      WORKFLOW_METRICS.stepsTotal,
      {
        workflow: handle.workflow,
        outcome: finish.outcome,
        synthesized: synthesized ? "true" : "false",
      },
      "工作流步骤结束次数（按工作流/结果/是否合成结算）",
    ).inc(1);
    getOrCreateHistogram(
      WORKFLOW_METRICS.stepDurationMs,
      { workflow: handle.workflow, outcome: finish.outcome },
      "工作流步骤耗时（ms）",
    ).observe(durationMs);
  } catch (error) {
    logger.debug("工作流步骤指标记录失败（已忽略）", {
      error: String(error),
    });
  }
  if (!handle.span) return;
  try {
    handle.span.setAttribute("workflow.step_outcome", finish.outcome);
    handle.span.setAttribute("workflow.step_duration_ms", durationMs);
    handle.span.setAttribute("workflow.step_synthesized", synthesized);
    getOTelTracing().endSpanSafe(
      handle.span,
      finish.outcome === "failed" ? SpanStatusCode.ERROR : SpanStatusCode.OK,
    );
  } catch {
    // @ignore-catch — span 收尾失败 ⇒ 观测降级
  }
}
