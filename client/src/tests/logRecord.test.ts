import { describe, expect, it } from "vitest";
import {
  fromApiLogEntry,
  fromAuditLogEvent,
  fromCronRunLogEntry,
  fromFrontendLogEntry,
  fromSessionEvent,
  normalizeSeverity,
} from "../utils/logRecord";

describe("LogRecord 统一模型适配器", () => {
  it("normalizeSeverity 归一化 warning/fatal/未知值", () => {
    expect(normalizeSeverity("warning")).toBe("warn");
    expect(normalizeSeverity("WARN")).toBe("warn");
    expect(normalizeSeverity("fatal")).toBe("fatal");
    expect(normalizeSeverity("critical")).toBe("error");
    expect(normalizeSeverity(undefined)).toBe("info");
  });

  it("API 日志适配为 LogRecord", () => {
    const record = fromApiLogEntry({
      id: "log-1",
      level: "error",
      message: "boom",
      timestamp: 1766740000000,
      source: "logger",
      module: "mod",
      details: '{"a":1}',
      traceId: "trace-1",
      spanId: "span-1",
    });
    expect(record).toMatchObject({
      id: "log-1",
      timestampMs: 1766740000000,
      severity: "error",
      source: "logger",
      module: "mod",
      message: "boom",
      traceId: "trace-1",
      spanId: "span-1",
    });
    expect(record.details).toEqual({ a: 1 });
  });

  it("前端日志 / Cron 日志 / 审计事件 / 会话事件适配", () => {
    const frontend = fromFrontendLogEntry({
      id: "f-1",
      timestamp: 1000,
      level: "warn",
      module: "ui",
      message: "slow",
      data: { ms: 20 },
    });
    expect(frontend).toMatchObject({
      id: "f-1",
      severity: "warn",
      source: "frontend",
      module: "ui",
    });

    const cron = fromCronRunLogEntry({
      id: "run-1",
      jobId: "job-a",
      ts: 1000,
      action: "finished",
      status: "failed",
      error: "failed",
      summary: "summary",
      runAtMs: 2000,
      durationMs: 30,
      sessionId: "sess-1",
    });
    expect(cron).toMatchObject({
      id: "run-1",
      timestampMs: 2000,
      severity: "error",
      source: "runlog",
      sessionId: "sess-1",
      status: "failed",
    });
    expect((cron.details as { error?: string }).error).toBe("failed");

    const audit = fromAuditLogEvent({
      timestamp: "2026-12-26T10:00:00.000Z",
      command: "rm -rf x",
      originalCommand: "rm -rf x",
      truncatedResult: "rm -rf x",
      decision: "auto_denied",
      riskLevel: "high",
      behavior: "deny",
      matchedRules: ["rm"],
      sessionContext: { sessionId: "sess-2" },
    });
    expect(audit).toMatchObject({
      severity: "error",
      source: "audit",
      sessionId: "sess-2",
    });

    const session = fromSessionEvent({
      seq: 5,
      time: 3000,
      sessionId: "sess-3",
      type: "tool/result",
      data: { isError: true, content: "bad" },
    });
    expect(session).toMatchObject({
      id: "sess-3:5",
      timestampMs: 3000,
      severity: "error",
      source: "session",
      sessionId: "sess-3",
      seq: 5,
    });
  });
});
