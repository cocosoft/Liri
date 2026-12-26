import type { LogEntry } from "../types";
import type { FrontendLogEntry } from "./logStore";
import type { CronRunLogEntry } from "../api/types/cron";
import type { AuditLogEvent } from "../services/securityService";

export type LogSeverity = "debug" | "info" | "warn" | "error" | "fatal";

export interface LogRecord {
  id: string;
  timestampMs: number;
  severity: LogSeverity;
  source: string;
  module: string;
  message: string;
  details?: unknown;
  traceId?: string;
  spanId?: string;
  sessionId?: string;
  seq?: number;
  status?: string;
  context?: Record<string, unknown>;
}

export interface SessionEventLike {
  seq: number;
  time: number;
  sessionId?: string;
  type: string;
  data?: unknown;
}

export function normalizeSeverity(value: unknown): LogSeverity {
  const raw = String(value ?? "").toLowerCase();
  switch (raw) {
    case "debug":
      return "debug";
    case "warn":
    case "warning":
      return "warn";
    case "error":
    case "critical":
      return "error";
    case "fatal":
      return "fatal";
    case "info":
    default:
      return "info";
  }
}

function parseDetails(details: unknown): unknown {
  if (typeof details !== "string") return details;
  try {
    return JSON.parse(details);
  } catch {
    // @ignore-catch: details 非 JSON 文本时保留原始字符串展示
    return details;
  }
}

export function fromApiLogEntry(entry: LogEntry): LogRecord {
  return {
    id: entry.id,
    timestampMs: entry.timestamp,
    severity: normalizeSeverity(entry.level),
    source: entry.source || "logger",
    module: entry.module || "app",
    message: entry.message,
    ...(entry.details !== undefined
      ? { details: parseDetails(entry.details) }
      : {}),
    ...(entry.traceId ? { traceId: entry.traceId } : {}),
    ...(entry.spanId ? { spanId: entry.spanId } : {}),
  };
}

export function fromFrontendLogEntry(entry: FrontendLogEntry): LogRecord {
  return {
    id: entry.id,
    timestampMs: entry.timestamp,
    severity: normalizeSeverity(entry.level),
    source: "frontend",
    module: entry.module,
    message: entry.message,
    ...(entry.data !== undefined ? { details: entry.data } : {}),
  };
}

export function fromCronRunLogEntry(entry: CronRunLogEntry): LogRecord {
  const failed = entry.status === "failed";
  const timestampMs = entry.runAtMs || entry.ts;
  return {
    id: entry.id,
    timestampMs,
    severity: failed ? "error" : "info",
    source: "runlog",
    module: "cron",
    message: `cron ${entry.jobId} ${entry.status}${entry.error ? `: ${entry.error}` : ""}`,
    status: entry.status,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    details: {
      jobId: entry.jobId,
      runAtMs: entry.runAtMs,
      durationMs: entry.durationMs,
      error: entry.error,
      summary: entry.summary,
      prompt: entry.prompt,
      sessionId: entry.sessionId,
      sessionKey: entry.sessionKey,
      model: entry.model,
      provider: entry.provider,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      deliveryStatus: entry.deliveryStatus,
      deliveryError: entry.deliveryError,
    },
  };
}

export function fromAuditLogEvent(event: AuditLogEvent): LogRecord {
  const denied = /denied|rejected|timeout/.test(event.decision);
  const severity: LogSeverity = denied
    ? event.riskLevel === "critical" || event.riskLevel === "high"
      ? "error"
      : "warn"
    : "info";
  const timestampMs = Date.parse(event.timestamp);
  return {
    id: `${event.sessionContext?.sessionId ?? "security"}:${event.timestamp}`,
    timestampMs: Number.isFinite(timestampMs) ? timestampMs : Date.now(),
    severity,
    source: "audit",
    module: "security:audit",
    message: `${event.decision}: ${event.command || event.originalCommand || event.truncatedResult}`,
    status: event.decision,
    ...(event.sessionContext?.sessionId
      ? { sessionId: event.sessionContext.sessionId }
      : {}),
    details: event,
  };
}

export function fromSessionEvent(event: SessionEventLike): LogRecord {
  const data = event.data as Record<string, unknown> | undefined;
  const isError = data?.isError === true || /error|fail/i.test(event.type);
  return {
    id: `${event.sessionId ?? "session"}:${event.seq}`,
    timestampMs: event.time,
    severity: isError ? "error" : "info",
    source: "session",
    module: event.type,
    message:
      typeof data?.content === "string"
        ? data.content
        : typeof data?.error === "string"
          ? data.error
          : event.type,
    ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    seq: event.seq,
    ...(data ? { details: data } : {}),
  };
}
