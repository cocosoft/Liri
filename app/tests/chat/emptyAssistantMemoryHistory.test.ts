// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B19 P1-C（2026-12-15）：空 assistant 历史污染源头拦截。
 *
 * 现场：`context/compaction{truncateReason:'history_sanitize'}` 每轮发送前丢弃大量空
 * assistant 条数（基线 5 次 23 条，增量累计 41 条）。根因是 blocks 回写（前端
 * SaveQueue / 工具轮快照）在 assistant 消息尚未创建时按 messageId 建占位，占位绕过
 * 落盘拒绝直接进入内存历史（且空串 text 块被旧落盘判据放行）。
 *
 * 修复后：空 assistant 在占位创建 / 回写 / 落盘三处统一由单一谓词拦截，
 * 不再进入 `session.messages`，发送前清洗 droppedEmpty 保持 0。
 */
import { describe, expect, it } from 'bun:test';
import type { Message } from '@modules/session/types/message';
import type { ChatSession } from '@modules/session/types/session';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';
import { ChatMessagePersistence } from '../../src/chat/manager/messagePersistence';
import { sanitizeHistoryPollution } from '../../src/chat/orchestrator/streamMessageHelpers';

function makeAssistant(id: string, content = ''): Message {
  return {
    id,
    sessionId: 'sess-empty',
    role: 'assistant',
    content,
    createdAt: new Date(1_700_000_000_000),
    updatedAt: new Date(1_700_000_000_000),
  } as Message;
}

function makeHarness(initialMessages: Message[] = []) {
  const session = {
    id: 'sess-empty',
    state: 'active',
    metadata: {},
    messages: initialMessages,
  } as unknown as ChatSession;
  const sent: UnifiedMessage[] = [];
  const persistence = new ChatMessagePersistence({
    chatSessions: new Map([['sess-empty', session]]),
    sessionGateway: {
      sendMessage: async (_sid: string, message: UnifiedMessage) => {
        sent.push(message);
      },
      updateMessage: async () => {},
      foldMessageProjection: async () => {},
    },
    getOrCreateEventLog: () =>
      ({ append: async () => ({ ok: true }) }) as never,
    rebuildToolCallSeqMap: async () => {},
    toolCallSeqMap: new Map<string, number>(),
    toolResultCallIds: new Set<string>(),
    toolCallNameMap: new Map<string, string>(),
    requestReconcile: () => {},
    pendingPersistPromises: new Set<Promise<void>>(),
    createAssistantMessage: (content: string, opts: { id: string }) => ({
      ...makeAssistant(opts.id, content),
    }),
    getStreamTailSeq: async () => 1,
    isStreaming: () => false,
  } as unknown as ConstructorParameters<typeof ChatMessagePersistence>[0]);
  return { persistence, session, sent };
}

describe('B19 P1-C：空 assistant 不进入内存历史', () => {
  it('blocks 回写占位：空 blocks 不创建消息也不落盘', async () => {
    const h = makeHarness();

    await h.persistence.updateMessageBlocks('sess-empty', 'assistant-1', []);

    expect(h.session.messages).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it('blocks 回写占位：仅空串 text 块（无可见正文）同样跳过', async () => {
    const h = makeHarness();

    await h.persistence.updateMessageBlocks('sess-empty', 'assistant-2', [
      { type: 'text', content: '' },
    ]);

    expect(h.session.messages).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });

  it('blocks 回写占位：带 tool_call 块的工具轮次不误伤', async () => {
    const h = makeHarness();

    await h.persistence.updateMessageBlocks('sess-empty', 'assistant-3', [
      { type: 'tool_call', id: 'call_1', name: 'glob' },
    ]);

    expect(h.session.messages).toHaveLength(1);
    expect(h.session.messages[0]?.id).toBe('assistant-3');
    expect(h.sent).toHaveLength(1);
  });

  it('占位被拦截后，发送前历史清洗 droppedEmpty 为 0', async () => {
    const h = makeHarness();
    await h.persistence.updateMessageBlocks('sess-empty', 'assistant-4', []);
    const result = sanitizeHistoryPollution(
      h.session.messages.map((m) => ({ role: m.role, content: m.content }))
    );
    expect(result.droppedEmpty).toBe(0);
    expect(result.messages).toHaveLength(0);
  });

  it('已有消息回写：不得被空 blocks 退化成空 assistant', async () => {
    const existing = makeAssistant('msg-existing', '已有正文');
    existing.blocks = [{ type: 'text', content: '已有正文' }];
    const h = makeHarness([existing]);

    await h.persistence.updateMessageBlocks(
      'sess-empty',
      'msg-existing',
      [],
      ''
    );

    expect(h.session.messages).toHaveLength(1);
    expect(h.session.messages[0]?.content).toBe('已有正文');
    expect(h.session.messages[0]?.blocks).toEqual([
      { type: 'text', content: '已有正文' },
    ]);
  });

  it('addAndPersistMessage：空正文 + 空串 text 块拒绝进入内存与落盘', async () => {
    const h = makeHarness();
    const empty = makeAssistant('msg-empty');
    empty.blocks = [{ type: 'text', content: '' }];

    await h.persistence.addAndPersistMessage('sess-empty', empty);

    expect(h.session.messages).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
  });
});
