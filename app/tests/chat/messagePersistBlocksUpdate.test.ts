// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * blocks 回写落盘：同 id 不得重复追加（2026-12-11，真机 `session_mxiuip534c9f298ae0`）。
 *
 * 真机证据：一条助手消息在 `messages.jsonl` 出现 3 行 ——
 *   行1 `finishReason=stop` + `startedAt`（消息落盘通道 `persistChatMessage`）；
 *   行2/行3 **无 `finishReason` / 无 `startedAt`**，仅 `lastEventSeq` 15→16 不同
 *   （blocks 回写通道 `updateMessageBlocks` 自建 UnifiedMessage + 每次回写都追加）。
 *
 * 三条断言对应三处修复：
 *   ① 载荷等价（正文/blocks/metadata/finishReason）⇒ **不落盘**（此前只差版本戳也会追加）；
 *   ② 载荷真变化 ⇒ 走**唯一构造点**，`finishReason` / `startedAt` 不得丢；
 *   ③ 非流式的收尾回写 ⇒ 立即折叠重复快照（流式中不折叠，避免每 200ms 全量重写）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@modules/session/types/message';
import type { ChatSession } from '@modules/session/types/session';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';

const dir = mkdtempSync(join(tmpdir(), 'msg-blocks-update-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Harness {
  persistence: ChatMessagePersistence;
  updates: UnifiedMessage[];
  folds: number;
}

const BLOCKS = [
  { id: 'blk_1', type: 'thinking', content: '思考' },
  { id: 'blk_2', type: 'text', content: '最终正文' },
];

function makeHarness(options: {
  sessionId: string;
  isStreaming: boolean;
  tailSeq: () => number;
}): Harness {
  mkdirSync(join(dir, options.sessionId), { recursive: true });
  const assistant = {
    id: 'msg-1',
    sessionId: options.sessionId,
    role: 'assistant',
    content: '最终正文',
    // 回合收尾时由 StreamPipeline 写下的字段——blocks 回写不得把它们抹掉（AB-11）
    finishReason: 'stop',
    startedAt: new Date(1_700_000_000_000),
    createdAt: new Date(1_700_000_001_000),
    blocks: [{ id: 'blk_0', type: 'status', content: '⏳ 正在准备…' }],
    metadata: { __streamedEventsWritten: true, model: 'm-1' },
    lastEventSeq: 15,
  } as unknown as Message;
  const session = {
    id: options.sessionId,
    state: 'active',
    metadata: {},
    messages: [assistant],
  } as unknown as ChatSession;

  const updates: UnifiedMessage[] = [];
  const harness: Harness = {
    persistence: undefined as unknown as ChatMessagePersistence,
    updates,
    folds: 0,
  };
  harness.persistence = new ChatMessagePersistence({
    chatSessions: new Map([[options.sessionId, session]]),
    sessionGateway: {
      sendMessage: async () => {},
      updateMessage: async (
        _sid: string,
        _mid: string,
        message: UnifiedMessage
      ) => {
        updates.push(message);
      },
      foldMessageProjection: async () => {
        harness.folds += 1;
      },
    },
    getOrCreateEventLog: () =>
      ({ append: async () => ({ ok: true }) }) as never,
    rebuildToolCallSeqMap: async () => {},
    toolCallSeqMap: new Map<string, number>(),
    toolResultCallIds: new Set<string>(),
    toolCallNameMap: new Map<string, string>(),
    requestReconcile: () => {},
    pendingPersistPromises: new Set<Promise<void>>(),
    createAssistantMessage: () => ({}) as never,
    getStreamTailSeq: async () => options.tailSeq(),
    isStreaming: () => options.isStreaming,
  } as unknown as ConstructorParameters<typeof ChatMessagePersistence>[0]);
  return harness;
}

describe('updateMessageBlocks：载荷等价即跳过（同 id 不重复追加）', () => {
  it('相同 blocks 连发两次、尾 seq 从 15 涨到 16 ⇒ 只落盘一次', async () => {
    let tailSeq = 15;
    const h = makeHarness({
      sessionId: 'sess-blocks-same',
      isStreaming: true,
      tailSeq: () => tailSeq,
    });

    await h.persistence.updateMessageBlocks(
      'sess-blocks-same',
      'msg-1',
      BLOCKS as Array<Record<string, unknown>>
    );
    tailSeq = 16; // 期间有新事件（真机行3 = seq16 的重复快照）
    await h.persistence.updateMessageBlocks(
      'sess-blocks-same',
      'msg-1',
      BLOCKS as Array<Record<string, unknown>>
    );

    expect(h.updates).toHaveLength(1);
  });
});

describe('updateMessageBlocks：唯一构造点不丢字段', () => {
  it('blocks 真变化 ⇒ 回写载荷保留 finishReason / startedAt', async () => {
    const h = makeHarness({
      sessionId: 'sess-blocks-keep',
      isStreaming: true,
      tailSeq: () => 15,
    });

    await h.persistence.updateMessageBlocks(
      'sess-blocks-keep',
      'msg-1',
      BLOCKS as Array<Record<string, unknown>>
    );

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.finishReason).toBe('stop');
    expect(h.updates[0]!.startedAt).toBe(1_700_000_000_000);
    expect(h.updates[0]!.lastEventSeq).toBe(15);
  });
});

describe('updateMessageBlocks：收尾折叠只发生在流结束后', () => {
  it('非流式回写 ⇒ 立即折叠重复快照', async () => {
    const h = makeHarness({
      sessionId: 'sess-blocks-fold',
      isStreaming: false,
      tailSeq: () => 15,
    });

    await h.persistence.updateMessageBlocks(
      'sess-blocks-fold',
      'msg-1',
      BLOCKS as Array<Record<string, unknown>>
    );
    // 折叠是 fire-and-forget，让出一次微任务
    await Promise.resolve();

    expect(h.updates).toHaveLength(1);
    expect(h.folds).toBe(1);
  });

  it('流式中回写 ⇒ 不折叠（避免去抖回写反复全量重写）', async () => {
    const h = makeHarness({
      sessionId: 'sess-blocks-stream',
      isStreaming: true,
      tailSeq: () => 15,
    });

    await h.persistence.updateMessageBlocks(
      'sess-blocks-stream',
      'msg-1',
      BLOCKS as Array<Record<string, unknown>>
    );

    expect(h.updates).toHaveLength(1);
    expect(h.folds).toBe(0);
  });
});
