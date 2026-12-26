import { describe, expect, it } from 'bun:test';
import {
  buildSessionTelemetryExport,
  serializeSessionTelemetryExport,
} from '../../../packages/service/src/session/kernel/SessionTelemetryExport';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>
): LiriEvent {
  return { type, seq, time: seq, sessionId: 's', data } as LiriEvent;
}

const events: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { content: 'TOP SECRET user body', messageId: 'u1' }),
  ev(3, 'assistant/text', {
    content: 'TOP SECRET assistant body',
    messageId: 'a1',
  }),
  ev(4, 'request/start', { turn: 1, model: 'm-1', reason: 'chat' }),
  ev(5, 'metric/timing', {
    stage: 'request',
    requestId: 4,
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 10,
    tokens: 130,
    ttft: 12,
  }),
  ev(6, 'request/end', {
    requestId: 4,
    turn: 1,
    outcome: 'success',
    durationMs: 50,
    stopReason: 'stop',
  }),
  ev(7, 'context/compaction', {
    phase: 'done',
    beforeTokens: 200,
    afterTokens: 80,
    summaryEmpty: true,
    message: 'Bearer secret-token-12345',
  }),
  ev(8, 'system/error', {
    module: 'http',
    action: 'test',
    error: 'password=123456 sk-secret123456789',
  }),
  ev(9, 'turn/end', { turn: 1, finishReason: 'stop' }),
];

describe('会话遥测导出（DSH session-telemetry 对齐）', () => {
  it('提取结构化记录，不导出消息正文/工具载荷，错误文本脱敏并计数', () => {
    const exported = buildSessionTelemetryExport({
      sessionId: 's',
      title: 'T',
      events,
      generatedAt: 1000,
    });
    expect(exported.version).toBe(1);
    expect(exported.disclosure).toEqual({
      includesMessageContent: false,
      includesToolPayloads: false,
      redacted: true,
      redactionCount: 3,
      recordCount: 7,
      generatedAt: 1000,
      formatVersion: 1,
    });
    expect(exported.records.map((r) => r.kind)).toEqual([
      'turn',
      'request',
      'metric',
      'request',
      'compaction',
      'error',
      'turn',
    ]);
    const serialized = JSON.stringify(exported);
    expect(serialized).not.toContain('TOP SECRET');
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('sk-secret');
    expect(serialized).not.toContain('secret-token');
    expect(exported.records.find((r) => r.kind === 'metric')?.tokens).toEqual({
      prompt: 100,
      completion: 20,
      cacheRead: 10,
      total: 130,
    });
    expect(exported.records.find((r) => r.kind === 'error')).toMatchObject({
      reason: 'http:test',
      message: '[REDACTED] [REDACTED]',
    });
  });

  it('redact=false 不脱敏但仍不导出正文；JSON/JSONL 合法；空事件稳定', () => {
    const unredacted = buildSessionTelemetryExport({
      sessionId: 's',
      events,
      redact: false,
    });
    expect(unredacted.disclosure.redacted).toBe(false);
    expect(unredacted.disclosure.redactionCount).toBe(0);
    const serialized = JSON.stringify(unredacted);
    expect(serialized).not.toContain('TOP SECRET');
    expect(serialized).toContain('sk-secret123456789');

    const parsed = JSON.parse(
      serializeSessionTelemetryExport(unredacted, 'json')
    );
    expect(parsed.sessionId).toBe('s');
    const lines = serializeSessionTelemetryExport(unredacted, 'jsonl')
      .split('\n')
      .filter(Boolean);
    expect(lines).toHaveLength(unredacted.records.length);
    for (const line of lines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    const empty = buildSessionTelemetryExport({
      sessionId: 'empty',
      events: [],
      generatedAt: 1,
    });
    expect(empty.records).toEqual([]);
    expect(empty.disclosure.recordCount).toBe(0);
  });
});
