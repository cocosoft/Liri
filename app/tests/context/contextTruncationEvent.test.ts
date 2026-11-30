/**
 * S4/B3（2026-11-30，INV-EC-B3）：**上下文丢弃必须显式留痕**。
 *
 * 修复前：`StreamPipeline._truncateApiMessages` 只打 `logger.debug('截断消息')`，
 * 发送前估算/精确截断也没有任何事件 ⇒ events.jsonl 无法回答"丢了几条、丢了多少 token"，
 * 用户与模型都不可感知（真机 `session_mwkthat73b80a6724f`：504k → no_effect → 静默截断）。
 *
 * 现在：截断落 `context/compaction{phase:'truncated'}`（含 droppedMessages / before / after /
 * truncateReason），并带一条用户可见状态块；无丢弃 ⇒ 不落事件（避免噪音）。
 */
import { describe, expect, test } from 'bun:test';
import {
  StreamPipeline,
  type PipelineContext,
} from '../../src/chat/pipeline/StreamPipeline.js';
import {
  applyPreSendProtection,
  type PreSendProtectionParams,
} from '../../src/chat/orchestrator/preSendContextProtection.js';
import {
  compactionOrchestrator,
  type CompactionOutcome,
} from '@modules/context';
import { deriveMessagesFromEvents } from '@modules/session/storage/EventMessageDeriver';
import type { LiriEvent } from '@modules/session/types/events.js';

const SESSION_ID = 'sess-s4-b3';

/** 最小可用 StreamPipeline 上下文（只用到 compactContext 读取的字段） */
function makePipelineContext(
  apiMessages: Record<string, unknown>[]
): PipelineContext {
  return {
    content: '',
    session: { id: SESSION_ID },
    // 刻意用**不存在的模型名**：窗口解析必落到默认值，截断可稳定触发
    options: { model: '__s4_b3_unknown_model__' },
    apiMessages,
    toolDefinitions: [],
    accumulatedContent: '',
    finalResponse: null,
    unifiedTracker: { resetStreamTokens() {}, recordCompaction() {} },
    imageContextService: {},
  } as unknown as PipelineContext;
}

async function withNotAppliedCompaction<T>(fn: () => Promise<T>): Promise<T> {
  const singleton = compactionOrchestrator as unknown as {
    compact: (...args: unknown[]) => Promise<CompactionOutcome>;
  };
  const original = singleton.compact;
  // 压缩"跳过"（不 applied）⇒ 走截断兜底
  singleton.compact = async () => ({ messages: [], applied: false });
  try {
    return await fn();
  } finally {
    singleton.compact = original;
  }
}

describe('INV-EC-B3：compactContext 透出可对账的截断记录', () => {
  test('超窗且压缩未生效 ⇒ truncated 带条数/前后 token/归因', async () => {
    // 1M 字符 ≈ 远超任何窗口；超过 BPE 上限后走 O(n) 启发式，测试成本可控
    const huge = 'x'.repeat(1_000_000);
    const pipeline = new StreamPipeline(
      makePipelineContext([
        { role: 'system', content: 'sys' },
        { role: 'user', content: huge },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'latest' },
      ])
    );

    const result = await withNotAppliedCompaction(() =>
      pipeline.compactContext()
    );

    expect(result.truncated).toBeDefined();
    expect(result.truncated?.droppedMessages).toBeGreaterThanOrEqual(1);
    expect(result.truncated?.afterTokens ?? 0).toBeLessThan(
      result.truncated?.beforeTokens ?? 0
    );
    expect(result.truncated?.reason).toBe('forced_compaction_ineffective');
  });

  test('未超窗 ⇒ 不产生 truncated（无丢弃就没有噪音事件）', async () => {
    const pipeline = new StreamPipeline(
      makePipelineContext([
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok' },
      ])
    );

    const result = await withNotAppliedCompaction(() =>
      pipeline.compactContext()
    );

    expect(result.truncated).toBeUndefined();
  });
});

describe('INV-EC-B3：发送前截断落 context/compaction{phase:"truncated"}', () => {
  function makeParams(truncate: boolean): {
    params: PreSendProtectionParams;
    events: LiriEvent[];
  } {
    const events: LiriEvent[] = [];
    const host = {
      async truncateApiMessages(messages: Record<string, unknown>[]) {
        if (!truncate) return;
        const idx = messages.findIndex((m) => m.role !== 'system');
        if (idx >= 0) messages.splice(idx, 1);
      },
      async appendStreamEvent(_sessionId: string, event: LiriEvent) {
        events.push(event);
        return { ok: true, tailSeq: events.length };
      },
    } as unknown as PreSendProtectionParams['host'];

    return {
      events,
      params: {
        host,
        apiMessages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'y'.repeat(400) },
          { role: 'assistant', content: 'ok' },
        ],
        toolDefinitions: [],
        activeClient: { getProviderId: () => 'test-provider' },
        options: { model: '__s4_b3_unknown_model__' },
        session: {
          id: SESSION_ID,
        } as unknown as PreSendProtectionParams['session'],
      },
    };
  }

  test('估算截断生效 ⇒ 事件带 droppedMessages / presend_estimate / 前后 token', async () => {
    const { params, events } = makeParams(true);
    await applyPreSendProtection(params);

    const truncated = events.filter(
      (e) =>
        e.type === 'context/compaction' &&
        (e.data as { phase?: string }).phase === 'truncated'
    );
    expect(truncated).toHaveLength(1);
    const data = truncated[0]?.data as {
      droppedMessages?: number;
      truncateReason?: string;
      beforeTokens?: number;
      afterTokens?: number;
    };
    expect(data.droppedMessages).toBe(1);
    expect(data.truncateReason).toBe('presend_estimate');
    expect(data.afterTokens ?? 0).toBeLessThan(data.beforeTokens ?? 0);
  });

  test('无丢弃 ⇒ 不落事件', async () => {
    const { params, events } = makeParams(false);
    await applyPreSendProtection(params);

    expect(events.filter((e) => e.type === 'context/compaction')).toHaveLength(
      0
    );
  });
});

describe('INV-EC-B3：truncated 事件不干扰消息派生', () => {
  test('phase="truncated" 无 compactedRange ⇒ 不合成任何消息', () => {
    const events = [
      {
        type: 'context/compaction',
        schemaVersion: 1,
        seq: 1,
        time: Date.now(),
        sessionId: SESSION_ID,
        data: {
          phase: 'truncated',
          beforeTokens: 1000,
          afterTokens: 400,
          droppedMessages: 3,
          truncateReason: 'presend_estimate',
          message: '上下文已截断',
        },
      },
    ] as unknown as LiriEvent[];

    expect(deriveMessagesFromEvents(events, [])).toEqual([]);
  });
});
