/**
 * #2918：陈旧 awaiting_approval 标记读时清理后必须一次性落盘。
 *
 * 验证 MessageMutation.persistClearedApprovalMarkers：
 * - metadata 读时覆盖写入 clearAwaitingApprovalTurnMarker（派生读幂等干净）；
 * - 旧链 messages.jsonl 投影行清理 + fold；
 * - 内存会话消息同步清理；内核投影事件快照同步追加。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { AWAITING_APPROVAL_NOTICE } from '@shared/types';
import { setSessionGatewayKernelProjectionProvider } from '@modules/session/gateway/kernelProjection';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';

afterEach(() => {
  setSessionGatewayKernelProjectionProvider(null);
});

describe('MessageMutation.persistClearedApprovalMarkers (#2918)', () => {
  test('落盘 metadata 覆盖、清理投影行并折叠，同时清理内存消息', async () => {
    const session = {
      id: 's1',
      updatedAt: new Date(0),
      metadata: {
        messageOverrides: { other: { content: 'keep' } },
      } as Record<string, unknown>,
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: `\n\n${AWAITING_APPROVAL_NOTICE}`,
          finishReason: 'awaiting_approval',
          metadata: {
            finishReason: 'awaiting_approval',
            terminationReason: 'awaiting_approval',
            tool_calls: [{ id: 'call_1' }],
          },
        },
      ],
    };
    const storedSession = {
      metadata: {
        messageOverrides: { other: { content: 'keep' } },
      } as Record<string, unknown>,
    };
    const projectionMessages = [
      {
        id: 'm1',
        sessionId: 's1',
        role: 'assistant',
        content: AWAITING_APPROVAL_NOTICE,
        timestamp: 1,
        finishReason: 'awaiting_approval',
        lastEventSeq: 5,
        metadata: {
          finishReason: 'awaiting_approval',
          terminationReason: 'awaiting_approval',
          tool_calls: [{ id: 'call_1' }],
        },
      },
      {
        id: 'm2',
        sessionId: 's1',
        role: 'assistant',
        content: '正常回复',
        timestamp: 2,
        lastEventSeq: 6,
      },
    ];
    const updatedMessages: Array<{ id: string; message: unknown }> = [];
    let folded = 0;
    const gateway = {
      getSession: async () => storedSession,
      updateSession: async () => {},
      getMessages: async () => projectionMessages,
      updateMessage: async (
        _sid: string,
        id: string,
        message: (typeof projectionMessages)[number]
      ) => {
        updatedMessages.push({ id, message });
        const idx = projectionMessages.findIndex((m) => m.id === id);
        if (idx >= 0) projectionMessages[idx] = { ...message };
      },
      foldMessageProjection: async () => {
        folded += 1;
      },
      deleteMessages: async () => {},
    };
    const snapshots: unknown[] = [];
    setSessionGatewayKernelProjectionProvider(() => ({
      appendProjection: async (_sid, overlay) => {
        snapshots.push(overlay);
        return { ok: true };
      },
    }));

    const mutation = new MessageMutation({
      getChatManager: () =>
        ({
          updateMessageBlocks: async () => {},
          getSessionGateway: () => gateway,
        }) as never,
      getSessionManager: () =>
        ({
          getSession: () => session,
          updateSession: () => {},
        }) as never,
      getCleanupOrphanAttachments: () => async () => {},
      getDeriveSessionMessagesFromEvents: () => async () => null,
    });

    await mutation.persistClearedApprovalMarkers('s1', ['m1']);

    expect(
      (session.metadata.messageOverrides as Record<string, unknown>).m1
    ).toEqual({ clearAwaitingApprovalTurnMarker: true });
    expect(
      (session.metadata.messageOverrides as Record<string, unknown>).other
    ).toEqual({ content: 'keep' });
    expect(
      (storedSession.metadata.messageOverrides as Record<string, unknown>).m1
    ).toEqual({ clearAwaitingApprovalTurnMarker: true });

    expect(updatedMessages.map((item) => item.id)).toEqual(['m1']);
    const cleaned = updatedMessages[0]?.message as {
      content: string;
      finishReason?: string;
      lastEventSeq?: number;
      metadata: Record<string, unknown>;
    };
    expect(cleaned.content).toBe('');
    expect(cleaned.finishReason).toBeUndefined();
    expect(cleaned.metadata.finishReason).toBeUndefined();
    expect(cleaned.metadata.terminationReason).toBeUndefined();
    expect(cleaned.lastEventSeq).toBe(5);
    expect(folded).toBe(1);

    const memory = session.messages[0] as {
      content: string;
      finishReason?: string;
      metadata: Record<string, unknown>;
    };
    expect(memory.content).toBe('');
    expect(memory.finishReason).toBeUndefined();
    expect(memory.metadata.finishReason).toBeUndefined();
    expect(snapshots.length).toBe(1);
    expect(snapshots[0]).toMatchObject({
      messageOverrides: {
        m1: { clearAwaitingApprovalTurnMarker: true },
        other: { content: 'keep' },
      },
    });
  });
});
