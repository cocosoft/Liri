import { describe, expect, it } from 'bun:test';
import { deriveSessionLogStats } from '../../../packages/service/src/session/kernel/SessionLogStatsProjection';
import { deriveSessionTurnOutline } from '../../../packages/service/src/session/kernel/SessionTurnOutlineProjection';
import { SessionLogProjectionCache } from '../../../packages/service/src/session/kernel/SessionLogProjectionCache';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(seq: number, type: string, data: unknown = {}): LiriEvent {
  return {
    type,
    seq,
    time: seq,
    sessionId: 's-test',
    data,
  } as LiriEvent;
}

describe('全日志 Stats / TurnOutline 投影', () => {
  it('deriveSessionLogStats 覆盖完整日志（不截断 100k 事件）且统计步骤/工具/耗时', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hello' }),
      ev(3, 'request/start', { turn: 1, model: 'm' }),
      ev(4, 'assistant/tool_call', {
        toolCallId: 't1',
        name: 'read',
        args: {},
      }),
      ev(5, 'tool/result', { callSeq: 4, toolCallId: 't1', result: 'ok' }),
      ev(6, 'request/end', {
        outcome: 'completed',
        requestId: 3,
        durationMs: 120,
      }),
      ev(7, 'assistant/text', { content: 'done' }),
      ev(8, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    for (let i = 9; i <= 100001; i += 1)
      events.push(ev(i, 'metric/timing', {}));
    const stats = deriveSessionLogStats(events);
    expect(stats.eventCount).toBe(100001);
    expect(stats.lastSeq).toBe(100001);
    expect(stats.turns).toBe(1);
    expect(stats.steps).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(stats.llmWallMs).toBe(120);
  });

  it('deriveSessionLogStats 聚合 token/缓存/错误与中止遥测指标', () => {
    const events: LiriEvent[] = [
      ev(1, 'request/start', { turn: 1, model: 'm' }),
      ev(2, 'metric/timing', {
        stage: 'request',
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        cacheCreationTokens: 5,
        tokens: 120,
        ttft: 12,
      }),
      ev(3, 'request/end', { outcome: 'success', durationMs: 200 }),
      ev(4, 'request/start', { turn: 1, model: 'm' }),
      ev(5, 'metric/timing', { stage: 'request', tokens: 50 }),
      ev(6, 'request/end', { outcome: 'error', durationMs: 30 }),
      ev(7, 'request/start', { turn: 1, model: 'm' }),
      ev(8, 'request/end', { outcome: 'aborted', durationMs: 10 }),
      ev(9, 'assistant/tool_call', {
        toolCallId: 't1',
        name: 'read',
        args: {},
      }),
      ev(10, 'tool/result', {
        callSeq: 9,
        toolCallId: 't1',
        result: 'boom',
        isError: true,
      }),
    ];
    const stats = deriveSessionLogStats(events);
    expect(stats.promptTokens).toBe(100);
    expect(stats.completionTokens).toBe(20);
    expect(stats.cacheReadTokens).toBe(30);
    expect(stats.cacheCreationTokens).toBe(5);
    expect(stats.totalTokens).toBe(170);
    expect(stats.llmErrorCount).toBe(1);
    expect(stats.llmAbortedCount).toBe(1);
    expect(stats.toolErrorCount).toBe(1);
    expect(stats.llmRequests).toBe(3);
    expect(stats.llmWallMs).toBe(240);
    expect(stats.firstTokenMs).toBe(12);
  });

  it('deriveSessionLogStats 按模型聚合请求/耗时/token/错误（缺失配对归 unknown）', () => {
    const events: LiriEvent[] = [
      ev(1, 'request/start', { turn: 1, model: 'm-a' }),
      ev(2, 'metric/timing', {
        stage: 'request',
        requestId: 1,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 10,
      }),
      ev(3, 'request/end', {
        requestId: 1,
        outcome: 'success',
        durationMs: 50,
      }),
      ev(4, 'request/start', { turn: 1, model: 'm-b' }),
      ev(5, 'metric/timing', {
        stage: 'request',
        requestId: 4,
        inputTokens: 50,
        outputTokens: 5,
      }),
      ev(6, 'request/end', { requestId: 4, outcome: 'error', durationMs: 30 }),
      ev(7, 'request/end', { outcome: 'aborted', durationMs: 10 }),
      ev(8, 'request/start', { turn: 2 }),
      ev(9, 'metric/timing', { stage: 'request', requestId: 8, tokens: 9 }),
      ev(10, 'request/end', {
        requestId: 8,
        outcome: 'success',
        durationMs: 0,
      }),
    ];
    const stats = deriveSessionLogStats(events);
    expect(stats.modelBreakdown['m-a']).toEqual({
      llmRequests: 1,
      llmWallMs: 50,
      promptTokens: 100,
      completionTokens: 20,
      cacheReadTokens: 10,
      cacheCreationTokens: 0,
      totalTokens: 120,
      llmErrorCount: 0,
      llmAbortedCount: 0,
    });
    expect(stats.modelBreakdown['m-b']).toEqual({
      llmRequests: 1,
      llmWallMs: 30,
      promptTokens: 50,
      completionTokens: 5,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 55,
      llmErrorCount: 1,
      llmAbortedCount: 0,
    });
    expect(stats.modelBreakdown['unknown']).toEqual({
      llmRequests: 1,
      llmWallMs: 10,
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 9,
      llmErrorCount: 0,
      llmAbortedCount: 1,
    });
  });

  it('SessionLogProjectionCache 按事件 revision 身份命中，revision 变化后失效', () => {
    const cache = new SessionLogProjectionCache<number>(8);
    const id1 = { sessionId: 's', generation: 1, lastSeq: 2, eventCount: 2 };
    let computed = 0;
    expect(cache.getOrCompute('stats', id1, () => ++computed)).toBe(1);
    expect(cache.getOrCompute('stats', id1, () => ++computed)).toBe(1);
    expect(cache.get('stats', id1)).toBe(1);
    const id2 = { ...id1, lastSeq: 3, eventCount: 3 };
    expect(cache.get('stats', id2)).toBeUndefined();
    expect(cache.getOrCompute('stats', id2, () => ++computed)).toBe(2);
    expect(computed).toBe(2);
  });

  it('deriveSessionTurnOutline 排除注入/tool 内容，未结算轮无 assistant 预览，提供 startSeq', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: '用户问题' }),
      ev(3, 'context/steering', { message: '注入的上下文' }),
      ev(4, 'assistant/thinking', { content: '思考' }),
      ev(5, 'assistant/text', { content: '回复内容' }),
      ev(6, 'tool/result', {
        callSeq: 4,
        toolCallId: 't1',
        result: '工具输出',
      }),
      ev(7, 'turn/end', { turn: 1, finishReason: 'stop' }),
      ev(8, 'turn/start', { turn: 2 }),
      ev(9, 'user/message', { content: '第二轮' }),
      ev(10, 'assistant/text', { content: '尚未结束' }),
    ];
    const outline = deriveSessionTurnOutline(events, 3);
    expect(outline.totalTurns).toBe(2);
    expect(outline.lastSeq).toBe(10);
    expect(outline.eventRevision).toBe('3:10:10');
    expect(outline.turns[0]).toMatchObject({
      turnIndex: 1,
      startSeq: 1,
      endSeq: 7,
      status: 'settled',
      userPreview: '用户问题',
      assistantPreview: '回复内容',
    });
    expect(outline.turns[1]).toMatchObject({
      turnIndex: 2,
      startSeq: 8,
      endSeq: null,
      status: 'open',
      assistantPreview: '',
    });
  });

  it('deriveSessionTurnOutline 投影逐 turn 结构化元数据（文件/子代理/MCP/web/附件）', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', {
        content: '处理附件',
        attachments: [{ name: 'report.pdf' }, 'inline.txt'],
      }),
      ev(3, 'assistant/tool_call', {
        toolCallId: 't1',
        name: 'file_edit',
        args: { path: 'src/a.ts' },
      }),
      ev(4, 'assistant/tool_call', {
        toolCallId: 't2',
        name: 'file_write',
        args: { file_path: 'src/b.ts' },
      }),
      ev(5, 'assistant/tool_call', {
        toolCallId: 't3',
        name: 'file_edit',
        args: { path: 'src/a.ts' },
      }),
      ev(6, 'assistant/tool_call', {
        toolCallId: 't4',
        name: 'agent_task',
        args: {},
      }),
      ev(7, 'assistant/tool_call', {
        toolCallId: 't5',
        name: 'mcp__weather__forecast',
        args: {},
      }),
      ev(8, 'assistant/tool_call', {
        toolCallId: 't6',
        name: 'web_search',
        args: {},
      }),
      ev(9, 'assistant/tool_call', {
        toolCallId: 't7',
        name: 'web_fetch',
        args: {},
      }),
      ev(10, 'turn/end', { turn: 1, finishReason: 'stop' }),
      ev(11, 'turn/start', { turn: 2 }),
      ev(12, 'assistant/tool_call', {
        toolCallId: 't8',
        name: 'mcp__fs__read',
        args: {},
      }),
    ];
    const outline = deriveSessionTurnOutline(events);
    expect(outline.turns[0].metadata).toEqual({
      files: ['src/a.ts', 'src/b.ts'],
      agents: ['agent_task'],
      attachments: ['report.pdf', 'inline.txt'],
      mcpTools: ['mcp__weather__forecast'],
      webSearches: 2,
      toolCount: 7,
    });
    expect(outline.turns[1].metadata).toEqual({
      files: [],
      agents: [],
      attachments: [],
      mcpTools: ['mcp__fs__read'],
      webSearches: 0,
      toolCount: 1,
    });
  });
});
