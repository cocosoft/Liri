// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * session-doctor（P0-1，2026-12-21）
 *
 * 纯函数诊断契约：
 * - 合法会话无诊断告警；
 * - 重叠 turn / 挂起轮被关闭 / 重复工具结果 / 压缩负收益 / 未收口请求必须被如实检出；
 * - 指标聚合可从各会话诊断稳定汇总，供基线文件与门禁对比。
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
import {
  collectSessionMetrics,
  inspectSessionEvents,
  listSessionEventFiles,
  parseCliArgs,
  resolveSessionsRoot,
} from '../../scripts/session-doctor';

function ev<T extends LiriEvent['type']>(
  type: T,
  seq: number,
  data: LiriEventMap[T],
  sessionId = 'session_test'
): LiriEvent<T> {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: seq * 1000,
    sessionId,
    data,
  };
}

function codes(events: LiriEvent[]): string[] {
  return inspectSessionEvents(events).violations.map((v) => v.code);
}

function legalSession(): LiriEvent[] {
  return [
    ev('turn/start', 1, { turn: 1 }),
    ev('assistant/tool_call', 2, {
      toolCallId: 'call-1',
      name: 'file_read',
      args: { path: 'README.md' },
    }),
    ev('tool/result', 3, {
      callSeq: 2,
      toolCallId: 'call-1',
      result: 'ok',
    }),
    ev('request/start', 4, { turn: 1, reason: 'chat' }),
    ev('request/end', 5, {
      outcome: 'success',
      requestId: 4,
      turn: 1,
    }),
    ev('context/compaction', 6, {
      phase: 'done',
      beforeTokens: 1000,
      afterTokens: 600,
      summary: 'compact summary',
    }),
    ev('turn/end', 7, { turn: 1, finishReason: 'stop' }),
  ];
}

describe('session-doctor / inspectSessionEvents', () => {
  test('合法会话无告警', () => {
    const diagnostic = inspectSessionEvents(legalSession());
    expect(diagnostic.violations).toEqual([]);
    expect(diagnostic.eventCount).toBe(7);
    expect(diagnostic.sessionId).toBe('session_test');
  });

  test('重叠 turn 报 TURN_OVERLAP', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('turn/start', 2, { turn: 2 }),
      ev('turn/end', 3, { turn: 2, finishReason: 'stop' }),
      ev('turn/end', 4, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).toContain('TURN_OVERLAP');
  });

  test('挂起轮写 turn/end 报 SUSPENDED_TURN_ENDED', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('session/suspension', 2, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).toContain('SUSPENDED_TURN_ENDED');
  });

  test('同调用重复 tool/result 报 DUPLICATE_TOOL_RESULT', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-1',
        name: 'file_read',
        args: {},
      }),
      ev('tool/result', 3, {
        callSeq: 2,
        toolCallId: 'call-1',
        result: 'first',
      }),
      ev('tool/result', 4, {
        callSeq: 2,
        toolCallId: 'call-1',
        result: 'second',
      }),
      ev('turn/end', 5, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).toContain('DUPLICATE_TOOL_RESULT');
  });

  test('压缩 applied 但 afterTokens >= beforeTokens 报 COMPACTION_NON_MONOTONIC', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('context/compaction', 2, {
        phase: 'done',
        beforeTokens: 100,
        afterTokens: 150,
        summary: 'summary',
      }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).toContain('COMPACTION_NON_MONOTONIC');
  });

  test('request/start 未配对 request/end 报 REQUEST_UNCLOSED', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('request/start', 2, { turn: 1, reason: 'chat' }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).toContain('REQUEST_UNCLOSED');
  });

  test('Tier2 显式 summaryEmpty 的压缩事件不记空摘要违规', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('context/compaction', 2, {
        phase: 'done',
        beforeTokens: 1000,
        afterTokens: 600,
        summary: '',
        summaryEmpty: true,
      }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    expect(codes(events)).not.toContain('COMPACTION_EMPTY_SUMMARY');
  });

  test('resolveSessionsRoot 优先 data/sessions 且文件发现跳过隐藏分区', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-session-doctor-'));
    try {
      mkdirSync(join(root, 'sessions', 'persistence'), { recursive: true });
      mkdirSync(join(root, 'data', 'sessions', 'p1', 's1'), {
        recursive: true,
      });
      writeFileSync(
        join(root, 'data', 'sessions', 'p1', 's1', 'events.jsonl'),
        '',
        'utf8'
      );
      mkdirSync(join(root, 'data', 'sessions', '.trash', 'old'), {
        recursive: true,
      });
      writeFileSync(
        join(root, 'data', 'sessions', '.trash', 'old', 'events.jsonl'),
        '',
        'utf8'
      );
      const sessionsRoot = resolveSessionsRoot(root);
      expect(sessionsRoot).toBe(join(resolve(root), 'data', 'sessions'));
      const files = listSessionEventFiles(sessionsRoot);
      expect(files.map((f) => f.sessionId)).toEqual(['s1']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('listSessionEventFiles 支持按会话前缀排除噪音会话', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-session-doctor-'));
    try {
      for (const id of ['keep_1', 'legacy_1', 'legacy_2']) {
        mkdirSync(join(root, 'p1', id), { recursive: true });
        writeFileSync(join(root, 'p1', id, 'events.jsonl'), '', 'utf8');
      }
      const files = listSessionEventFiles(root, undefined, {
        excludePrefixes: ['legacy_'],
      });
      expect(files.map((f) => f.sessionId)).toEqual(['keep_1']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('parseCliArgs 解析排除前缀与最小事件数', () => {
    const options = parseCliArgs([
      '--home',
      'C:/data',
      '--session',
      'sid-1',
      '--exclude-prefix',
      'legacy_',
      '--exclude-prefix=test_',
      '--min-events',
      '5',
      '--metrics',
      '--json',
    ]);
    expect(options.home).toBe('C:/data');
    expect(options.session).toBe('sid-1');
    expect(options.excludePrefixes).toEqual(['legacy_', 'test_']);
    expect(options.minEvents).toBe(5);
    expect(options.metrics).toBe(true);
    expect(options.json).toBe(true);
  });

  test('collectSessionMetrics 聚合会话与违规计数', () => {
    const overlap = [
      ev('turn/start', 1, { turn: 1 }, 'session_bad'),
      ev('turn/start', 2, { turn: 2 }, 'session_bad'),
      ev('turn/end', 3, { turn: 2, finishReason: 'stop' }, 'session_bad'),
      ev('turn/end', 4, { turn: 1, finishReason: 'stop' }, 'session_bad'),
    ];
    const diagnostics = [
      inspectSessionEvents(legalSession()),
      inspectSessionEvents(overlap),
    ];
    const metrics = collectSessionMetrics(diagnostics);
    expect(metrics.sessions).toBe(2);
    expect(metrics.violations).toBeGreaterThan(0);
    expect(metrics.overlappingTurns).toBe(1);
  });
});
