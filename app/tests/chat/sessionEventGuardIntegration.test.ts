// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 事件追加边界不变量护栏集成测试（P1-2，2026-12-21）
 *
 * 使用真实 EventLogStorage + 隔离数据目录验证：
 * - 合法流式 / 挂起 / 续跑 / 收口事件正常落盘；
 * - 重复 tool/result（假结果覆盖真实结果）被拒绝且不落盘；
 * - 挂起轮直接写 turn/end 被拒绝并返回结构化原因；
 * - 被拒绝事件不推进事件日志，后续合法收口仍可落盘。
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  resolveDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
import type { Message } from '@modules/session/types/message';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { ChatEventLogStore } from '../../src/chat/manager/eventLogStore';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';
import {
  activateExecutionScope,
  advanceSessionEpoch,
  createExecutionScope,
  deactivateExecutionScope,
} from '../../src/chat/manager/sessionExecutionScope';
import { __resetTurnEndRegistry } from '../../src/chat/turnEndRegistry';

interface GuardedAppendResult {
  ok: boolean;
  reason?: string;
  tailSeq: number;
  violation?: { code: string };
}

let sessionCounter = 0;
const SESSION_PREFIX = `session_guard_${Date.now()}`;

function ev<T extends LiriEvent['type']>(
  type: T,
  data: LiriEventMap[T],
  sessionId: string
): LiriEvent<T> {
  return {
    type,
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId,
    data,
  };
}

function makeStore(): { store: ChatEventLogStore; sessionId: string } {
  const sessionId = `${SESSION_PREFIX}_${++sessionCounter}`;
  mkdirSync(
    join(resolveDataDir(), 'sessions', resolveWorktreeHash(), sessionId),
    { recursive: true }
  );
  const toolCallSeqMap = new Map<string, number>();
  const toolCallSeqMapRebuilt = new Set<string>();
  const toolResultCallIds = new Set<string>();
  const toolCallNameMap = new Map<string, string>();
  const store = new ChatEventLogStore({
    getCurrentSessionId: () => null,
    isCodeContext: () => false,
    getToolCallSeqMap: () => toolCallSeqMap,
    getToolCallSeqMapRebuilt: () => toolCallSeqMapRebuilt,
    getToolResultCallIds: () => toolResultCallIds,
    getToolCallNameMap: () => toolCallNameMap,
  });
  return { store, sessionId };
}

async function append(
  store: ChatEventLogStore,
  sessionId: string,
  event: LiriEvent
): Promise<GuardedAppendResult> {
  return store.appendStreamEvent(sessionId, event);
}

async function readEvents(
  store: ChatEventLogStore,
  sessionId: string
): Promise<LiriEvent[]> {
  return store.getOrCreateEventLog(sessionId).read();
}

beforeEach(() => {
  __resetTurnEndRegistry();
});

describe('ChatEventLogStore.appendStreamEvent：事件不变量护栏', () => {
  test('新会话（tail=0）首次追加不触发全量 read 回放', async () => {
    const { store, sessionId } = makeStore();
    const log = store.getOrCreateEventLog(sessionId);
    let readCalls = 0;
    const originalRead = log.read.bind(log);
    log.read = (async (
      query?: Parameters<typeof originalRead>[0]
    ): Promise<LiriEvent[]> => {
      readCalls += 1;
      return originalRead(query);
    }) as typeof log.read;

    const start = await append(
      store,
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(start.ok).toBe(true);
    expect(readCalls).toBe(0);
  });

  test('长会话（>1000 事件）回放读全量：第 1000 条之后的 turn/end 必须被看见', async () => {
    const { store, sessionId } = makeStore();
    const dir = join(
      resolveDataDir(),
      'sessions',
      resolveWorktreeHash(),
      sessionId
    );
    const lines: string[] = [];
    const base = Date.now();
    const mk = <T extends LiriEvent['type']>(
      seq: number,
      type: T,
      data: LiriEventMap[T]
    ) =>
      JSON.stringify({
        type,
        schemaVersion: 1,
        seq,
        time: base + seq,
        sessionId,
        data,
      });
    lines.push(mk(1, 'turn/start', { turn: 1 }));
    for (let seq = 2; seq <= 1001; seq++) {
      lines.push(
        mk(seq, 'assistant/text', {
          content: `chunk-${seq}`,
          messageId: 'm1',
        })
      );
    }
    // 真实的 turn/end 落在默认分页 limit=1000 之外
    lines.push(mk(1002, 'turn/end', { turn: 1, finishReason: 'stop' }));
    writeFileSync(join(dir, 'events.jsonl'), lines.join('\n') + '\n', 'utf-8');

    const next = await append(
      store,
      sessionId,
      ev('turn/start', { turn: 2 }, sessionId)
    );
    expect(next.ok).toBe(true);
    expect(next.tailSeq).toBe(1003);
  });

  test('Tier2 显式 summaryEmpty 的压缩事件允许落盘', async () => {
    const { store, sessionId } = makeStore();
    const start = await append(
      store,
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(start.ok).toBe(true);
    const compaction = await append(
      store,
      sessionId,
      ev(
        'context/compaction',
        {
          phase: 'done',
          beforeTokens: 1000,
          afterTokens: 600,
          summary: '',
          summaryEmpty: true,
        },
        sessionId
      )
    );
    expect(compaction.ok).toBe(true);
  });

  test('合法普通流式事件（turn/tool/result/end）全部落盘', async () => {
    const { store, sessionId } = makeStore();
    const start = await append(
      store,
      sessionId,
      ev('turn/start', { turn: 1 }, sessionId)
    );
    expect(start.ok).toBe(true);
    const call = await append(
      store,
      sessionId,
      ev(
        'assistant/tool_call',
        { toolCallId: 'call-1', name: 'file_read', args: {} },
        sessionId
      )
    );
    expect(call.ok).toBe(true);
    const result = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        { callSeq: call.tailSeq, toolCallId: 'call-1', result: 'ok' },
        sessionId
      )
    );
    expect(result.ok).toBe(true);
    const end = await append(
      store,
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId)
    );
    expect(end.ok).toBe(true);
    expect((await readEvents(store, sessionId)).length).toBe(4);
  });

  test('契约：重复 tool/result（假结果）被拒绝且不落盘，真实状态保持', async () => {
    const { store, sessionId } = makeStore();
    await append(store, sessionId, ev('turn/start', { turn: 1 }, sessionId));
    const call = await append(
      store,
      sessionId,
      ev(
        'assistant/tool_call',
        { toolCallId: 'call-1', name: 'file_read', args: {} },
        sessionId
      )
    );
    const real = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        { callSeq: call.tailSeq, toolCallId: 'call-1', result: 'real' },
        sessionId
      )
    );
    expect(real.ok).toBe(true);

    const fake = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        { callSeq: call.tailSeq, toolCallId: 'call-1', result: 'fake' },
        sessionId
      )
    );
    expect(fake.ok).toBe(false);
    expect(fake.reason).toBe('SESSION_INVARIANT_VIOLATION');
    expect(fake.violation?.code).toBe('DUPLICATE_TOOL_RESULT');
    expect((await readEvents(store, sessionId)).length).toBe(3);

    const end = await append(
      store,
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'stop' }, sessionId)
    );
    expect(end.ok).toBe(true);
    expect((await readEvents(store, sessionId)).length).toBe(4);
  });

  test('挂起轮直接写 turn/end 被拒绝，合法 expired→turn/end 收口可通过', async () => {
    const { store, sessionId } = makeStore();
    await append(store, sessionId, ev('turn/start', { turn: 1 }, sessionId));
    await append(
      store,
      sessionId,
      ev(
        'assistant/tool_call',
        { toolCallId: 'call-1', name: 'powershell', args: {} },
        sessionId
      )
    );
    const suspended = await append(
      store,
      sessionId,
      ev(
        'session/suspension',
        {
          phase: 'suspended',
          turn: 1,
          terminationReason: 'awaiting_approval',
        },
        sessionId
      )
    );
    expect(suspended.ok).toBe(true);

    const illegalEnd = await append(
      store,
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'canceled' }, sessionId)
    );
    expect(illegalEnd.ok).toBe(false);
    expect(illegalEnd.reason).toBe('SESSION_INVARIANT_VIOLATION');
    expect(illegalEnd.violation?.code).toBe('SUSPENDED_TURN_ENDED');
    expect((await readEvents(store, sessionId)).length).toBe(3);

    const expired = await append(
      store,
      sessionId,
      ev(
        'session/suspension',
        { phase: 'expired', turn: 1, reason: 'approval_expired' },
        sessionId
      )
    );
    expect(expired.ok).toBe(true);
    const legalEnd = await append(
      store,
      sessionId,
      ev(
        'turn/end',
        {
          turn: 1,
          finishReason: 'canceled',
          terminationReason: 'approval_expired',
        },
        sessionId
      )
    );
    expect(legalEnd.ok).toBe(true);
    expect((await readEvents(store, sessionId)).length).toBe(5);
  });

  test('审批挂起→同 turn 续跑→真实结果→收口全部落盘', async () => {
    const { store, sessionId } = makeStore();
    await append(store, sessionId, ev('turn/start', { turn: 1 }, sessionId));
    const call = await append(
      store,
      sessionId,
      ev(
        'assistant/tool_call',
        { toolCallId: 'call-1', name: 'powershell', args: {} },
        sessionId
      )
    );
    await append(
      store,
      sessionId,
      ev(
        'session/suspension',
        { phase: 'suspended', turn: 1, terminationReason: 'awaiting_approval' },
        sessionId
      )
    );
    const resumed = await append(
      store,
      sessionId,
      ev('session/suspension', { phase: 'resumed', turn: 1 }, sessionId)
    );
    expect(resumed.ok).toBe(true);
    const result = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        { callSeq: call.tailSeq, toolCallId: 'call-1', result: 'ok' },
        sessionId
      )
    );
    expect(result.ok).toBe(true);
    const end = await append(
      store,
      sessionId,
      ev('turn/end', { turn: 1, finishReason: 'tool_use' }, sessionId)
    );
    expect(end.ok).toBe(true);
    expect((await readEvents(store, sessionId)).length).toBe(6);
  });

  test('审批占位（历史 status-only 形态）后补写终态结果可落盘，重复终态仍被拒', async () => {
    const { store, sessionId } = makeStore();
    await append(store, sessionId, ev('turn/start', { turn: 1 }, sessionId));
    const call = await append(
      store,
      sessionId,
      ev(
        'assistant/tool_call',
        { toolCallId: 'call-approval', name: 'powershell', args: {} },
        sessionId
      )
    );
    expect(call.ok).toBe(true);
    const placeholder = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        {
          callSeq: call.tailSeq,
          toolCallId: 'call-approval',
          result: JSON.stringify({ status: 'awaiting_approval' }),
        },
        sessionId
      )
    );
    expect(placeholder.ok).toBe(true);
    const final = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        {
          callSeq: call.tailSeq,
          toolCallId: 'call-approval',
          result: '[FAILED:permission_denied]\n审批已过期（未执行）',
          isError: true,
          failureKind: 'permission_denied',
        },
        sessionId
      )
    );
    expect(final.ok).toBe(true);
    const duplicate = await append(
      store,
      sessionId,
      ev(
        'tool/result',
        {
          callSeq: call.tailSeq,
          toolCallId: 'call-approval',
          result: 'duplicate final',
        },
        sessionId
      )
    );
    expect(duplicate.ok).toBe(false);
    expect(duplicate.violation?.code).toBe('DUPLICATE_TOOL_RESULT');
    expect(
      (
        await append(
          store,
          sessionId,
          ev('turn/end', { turn: 1, finishReason: 'canceled' }, sessionId)
        )
      ).ok
    ).toBe(true);
  });

  test('消息持久化直写路径走统一受校验入口并处理拒绝', async () => {
    const sessionId = `${SESSION_PREFIX}_persist_${++sessionCounter}`;
    mkdirSync(
      join(resolveDataDir(), 'sessions', resolveWorktreeHash(), sessionId),
      { recursive: true }
    );
    const log = new EventLogStorage(sessionId, resolveWorktreeHash());
    const attempted: LiriEvent[] = [];
    const persistence = new ChatMessagePersistence({
      chatSessions: new Map(),
      sessionGateway: {} as never,
      getOrCreateEventLog: () => log,
      rebuildToolCallSeqMap: async () => {},
      toolCallSeqMap: new Map<string, number>(),
      toolResultCallIds: new Set<string>(),
      toolCallNameMap: new Map<string, string>(),
      requestReconcile: () => {},
      pendingPersistPromises: new Set(),
      createAssistantMessage: () => ({}) as never,
      getStreamTailSeq: async () => log.getTailSeq(),
      isStreaming: () => false,
      appendEventChecked: async (_sid: string, event: LiriEvent) => {
        attempted.push(event);
        return {
          ok: false,
          reason: 'SESSION_INVARIANT_VIOLATION',
          tailSeq: 0,
        };
      },
    } as never);
    const message = {
      id: 'msg-persist-guard',
      role: 'user',
      sessionId,
      content: 'hello',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as Message;
    await persistence.appendEventsForMessage(sessionId, message);
    expect(attempted.length).toBeGreaterThan(0);
    expect(
      (message.metadata as Record<string, unknown> | undefined)?.pendingRepair
    ).toBe(true);
    expect(await log.getTailSeq()).toBe(0);
  });

  test('活动执行作用域下消息持久化事件自动携带作用域，推进 epoch 后拒绝', async () => {
    const { store, sessionId } = makeStore();
    const scope = createExecutionScope(sessionId, 1);
    activateExecutionScope(scope);
    try {
      const start = await append(
        store,
        sessionId,
        ev('turn/start', { turn: 1 }, sessionId)
      );
      expect(start.ok).toBe(true);

      const log = store.getOrCreateEventLog(sessionId);
      const persistence = new ChatMessagePersistence({
        chatSessions: new Map(),
        sessionGateway: {} as never,
        getOrCreateEventLog: () => log,
        appendEventChecked: (sid: string, event: LiriEvent) =>
          store.appendEventChecked(sid, event),
        rebuildToolCallSeqMap: async () => {},
        toolCallSeqMap: new Map<string, number>(),
        toolResultCallIds: new Set<string>(),
        toolCallNameMap: new Map<string, string>(),
        requestReconcile: () => {},
        pendingPersistPromises: new Set(),
        createAssistantMessage: () => ({}) as never,
        getStreamTailSeq: async () => log.getTailSeq(),
        isStreaming: () => false,
      } as never);
      const firstMessage = {
        id: 'msg-active-scope-1',
        role: 'user',
        sessionId,
        content: 'hello',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Message;
      await persistence.appendEventsForMessage(sessionId, firstMessage);
      const beforeCount = (await readEvents(store, sessionId)).length;
      expect(beforeCount).toBeGreaterThan(1);

      advanceSessionEpoch(sessionId);
      const secondMessage = {
        id: 'msg-active-scope-2',
        role: 'user',
        sessionId,
        content: 'stale write',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Message;
      await persistence.appendEventsForMessage(sessionId, secondMessage);
      expect(
        (secondMessage.metadata as Record<string, unknown> | undefined)
          ?.pendingRepair
      ).toBe(true);
      expect((await readEvents(store, sessionId)).length).toBe(beforeCount);
    } finally {
      deactivateExecutionScope(scope);
    }
  });
});
