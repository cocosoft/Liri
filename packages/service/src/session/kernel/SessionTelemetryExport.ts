import type { LiriEvent } from '../types/events';
import { redactTranscriptText } from './SessionTranscriptExport';

/** 2026-12-26（对标 DSH session-telemetry）：只读结构化遥测导出（不含正文/工具载荷） */
export interface SessionTelemetryTokens {
  prompt?: number;
  completion?: number;
  cacheRead?: number;
  cacheCreation?: number;
  total?: number;
}

export interface SessionTelemetryRecord {
  kind: 'turn' | 'request' | 'metric' | 'compaction' | 'error';
  seq: number;
  time: number;
  turn?: number;
  requestId?: number;
  model?: string;
  outcome?: string;
  durationMs?: number;
  tokens?: SessionTelemetryTokens;
  beforeTokens?: number;
  afterTokens?: number;
  summaryEmpty?: boolean;
  reason?: string;
  message?: string;
}

export interface SessionTelemetryDisclosure {
  includesMessageContent: false;
  includesToolPayloads: false;
  redacted: boolean;
  redactionCount: number;
  recordCount: number;
  generatedAt: number;
  formatVersion: 1;
}

export interface SessionTelemetryExport {
  version: 1;
  sessionId: string;
  title?: string;
  disclosure: SessionTelemetryDisclosure;
  records: SessionTelemetryRecord[];
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function buildTokens(
  data: Record<string, unknown>
): SessionTelemetryTokens | undefined {
  const prompt = optionalNumber(data.inputTokens);
  const completion = optionalNumber(data.outputTokens);
  const cacheRead = optionalNumber(data.cacheReadTokens);
  const cacheCreation = optionalNumber(data.cacheCreationTokens);
  const explicitTotal = optionalNumber(data.tokens);
  const total =
    explicitTotal ??
    (prompt !== undefined || completion !== undefined
      ? (prompt ?? 0) + (completion ?? 0)
      : undefined);
  if (
    prompt === undefined &&
    completion === undefined &&
    cacheRead === undefined &&
    cacheCreation === undefined &&
    total === undefined
  ) {
    return undefined;
  }
  return {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(completion !== undefined ? { completion } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreation } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

export function buildSessionTelemetryExport(input: {
  sessionId: string;
  title?: string;
  events: readonly LiriEvent[];
  redact?: boolean;
  generatedAt?: number;
}): SessionTelemetryExport {
  const redact = input.redact !== false;
  let redactionCount = 0;
  const records: SessionTelemetryRecord[] = [];
  const redactText = (value: string): string => {
    if (!redact) return value;
    const result = redactTranscriptText(value);
    redactionCount += result.redactedCount;
    return result.text;
  };
  for (const event of input.events) {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const base = { seq: event.seq, time: event.time };
    if (event.type === 'turn/start') {
      const turn = optionalNumber(data.turn);
      records.push({
        ...base,
        kind: 'turn',
        ...(turn !== undefined ? { turn } : {}),
        reason: 'start',
      });
    } else if (event.type === 'turn/end') {
      const turn = optionalNumber(data.turn);
      const outcome = optionalString(data.finishReason);
      records.push({
        ...base,
        kind: 'turn',
        ...(turn !== undefined ? { turn } : {}),
        ...(outcome ? { outcome } : {}),
        reason: 'end',
      });
    } else if (event.type === 'request/start') {
      const turn = optionalNumber(data.turn);
      const model = optionalString(data.model);
      records.push({
        ...base,
        kind: 'request',
        requestId: event.seq,
        ...(turn !== undefined ? { turn } : {}),
        ...(model ? { model } : {}),
        reason: optionalString(data.reason) ?? 'start',
      });
    } else if (event.type === 'request/end') {
      const turn = optionalNumber(data.turn);
      const requestId = optionalNumber(data.requestId);
      const durationMs = optionalNumber(data.durationMs);
      const outcome = optionalString(data.outcome);
      records.push({
        ...base,
        kind: 'request',
        ...(requestId !== undefined ? { requestId } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(outcome ? { outcome } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        reason: optionalString(data.stopReason) ?? 'end',
      });
    } else if (event.type === 'metric/timing') {
      const requestId = optionalNumber(data.requestId);
      const turn = optionalNumber(data.turn);
      const tokens = buildTokens(data);
      const durationMs = optionalNumber(data.durationMs ?? data.ttft);
      records.push({
        ...base,
        kind: 'metric',
        ...(requestId !== undefined ? { requestId } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(tokens ? { tokens } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        reason: optionalString(data.stage) ?? 'timing',
      });
    } else if (event.type === 'context/compaction') {
      const beforeTokens = optionalNumber(data.beforeTokens);
      const afterTokens = optionalNumber(data.afterTokens);
      const reason = optionalString(data.phase) ?? 'compaction';
      records.push({
        ...base,
        kind: 'compaction',
        reason,
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(data.summaryEmpty === true ? { summaryEmpty: true } : {}),
        ...(optionalString(data.message)
          ? { message: redactText(String(data.message)) }
          : {}),
      });
    } else if (event.type === 'system/error') {
      const moduleName = optionalString(data.module) ?? 'unknown';
      const action = optionalString(data.action) ?? 'unknown';
      const errorText =
        optionalString(data.error) ??
        optionalString(data.message) ??
        optionalString(data.failureMessage);
      records.push({
        ...base,
        kind: 'error',
        reason: `${moduleName}:${action}`,
        ...(errorText ? { message: redactText(errorText) } : {}),
      });
    }
  }
  return {
    version: 1,
    sessionId: input.sessionId,
    ...(input.title ? { title: input.title } : {}),
    disclosure: {
      includesMessageContent: false,
      includesToolPayloads: false,
      redacted: redact,
      redactionCount,
      recordCount: records.length,
      generatedAt: input.generatedAt ?? Date.now(),
      formatVersion: 1,
    },
    records,
  };
}

export function serializeSessionTelemetryExport(
  exported: SessionTelemetryExport,
  format: 'json' | 'jsonl'
): string {
  if (format === 'jsonl') {
    return exported.records.map((record) => JSON.stringify(record)).join('\n');
  }
  return JSON.stringify(exported, null, 2);
}
