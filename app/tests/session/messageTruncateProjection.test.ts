/**
 * 截断消息（回退）必须写删除墓碑 + 内核投影事件，且墓碑使用闭区间上界，
 * 避免事件派生路径把被截断消息复活或隐藏后续新消息。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import { setSessionGatewayKernelProjectionProvider } from '@modules/session/gateway/kernelProjection';

afterEach(() => {
  setSessionGatewayKernelProjectionProvider(null);
});

describe('消息截断投影墓碑与内核事件（W5）', () => {
  test('truncateMessages 写入闭区间墓碑并追加内核投影快照', async () => {
    const session = {
      id: 's-trunc',
      metadata: {} as Record<string, unknown>,
    };
    const projections: Array<Record<string, unknown>> = [
      { id: 'u1', role: 'user', content: 'u1', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'a1', timestamp: 2 },
      { id: 'u2', role: 'user', content: 'u2', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'a2', timestamp: 4 },
    ];
    const deleted = new Set<string>();
    const gateway = {
      getSession: async () => ({
        metadata: session.metadata as Record<string, unknown>,
      }),
      updateSession: async () => {},
      getMessages: async () =>
        projections.filter((m) => !deleted.has(String(m.id))),
      deleteMessages: async (_sid: string, ids: string[]) => {
        for (const id of ids) deleted.add(id);
      },
      undoRoundsSince: async () => [],
    };
    const captured: Array<{ sessionId: string; overlay: unknown }> = [];
    setSessionGatewayKernelProjectionProvider(() => ({
      appendProjection: async (sessionId, overlay) => {
        captured.push({ sessionId, overlay });
        return { ok: true };
      },
    }));
    const mutation = new MessageMutation({
      getChatManager: () => ({ getSessionGateway: () => gateway }) as never,
      getSessionManager: () =>
        ({
          getSession: () => session,
          updateSession: () => {},
        }) as never,
      getCleanupOrphanAttachments: () => async () => {},
      getDeriveSessionMessagesFromEvents: () => async () => [
        { id: 'u1', role: 'user', lastEventSeq: 2 },
        { id: 'a1', role: 'assistant', lastEventSeq: 3 },
        { id: 'u2', role: 'user', lastEventSeq: 5 },
        { id: 'a2', role: 'assistant', lastEventSeq: 6 },
      ],
    });

    const result = await mutation.truncateMessages('s-trunc', 'u2');
    expect(result.success).toBe(true);
    expect(result.deletedMessageIds).toEqual(['u2', 'a2']);
    expect(session.metadata.deletedMessageRanges).toEqual([
      { startSeq: 5, endSeq: 6 },
    ]);
    expect(captured).toHaveLength(1);
    expect(captured[0].sessionId).toBe('s-trunc');
    expect(captured[0].overlay).toEqual({
      deletedMessageRanges: [{ startSeq: 5, endSeq: 6 }],
      messageOverrides: {},
    });
  });
});
