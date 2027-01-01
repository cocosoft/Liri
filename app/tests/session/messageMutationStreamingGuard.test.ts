/**
 * #2852：消息删除/回滚并发防护以 ChatManager.isSessionStreaming 为权威，
 * 不再依赖可能滞后的 session.metadata.isStreaming。
 */
import { describe, expect, test } from 'bun:test';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';

function makeMutation(options: {
  authoritativeStreaming: boolean;
  metadataIsStreaming?: boolean;
}) {
  let getMessagesCalls = 0;
  const session = {
    metadata: options.metadataIsStreaming ? { isStreaming: true } : {},
  };
  const gateway = {
    async getSession() {
      return session as never;
    },
    async getMessages() {
      getMessagesCalls++;
      return [] as never[];
    },
    async updateSession() {},
    async deleteMessages() {},
  };
  const mutation = new MessageMutation({
    getChatManager: () =>
      ({
        isSessionStreaming: () => options.authoritativeStreaming,
        getSessionGateway: () => gateway,
        updateMessageBlocks: async () => {},
        undoRoundsSince: async () => [],
        getSessions: () => [],
        getStreamTailSeq: async () => 0,
        appendStreamEvent: async () => undefined,
        getLLMClient: () => null,
      }) as never,
    getSessionManager: () =>
      ({
        getSession: () => session,
        updateSession: () => undefined,
      }) as never,
    getCleanupOrphanAttachments: () => async () => {},
    getDeriveSessionMessagesFromEvents: () => async () => null,
  });
  return { mutation, getMessagesCalls: () => getMessagesCalls };
}

describe('messageMutation 流态并发防护（#2852）', () => {
  test('权威流态为 true（metadata 无标记）⇒ delete/truncate 均 409', async () => {
    const { mutation, getMessagesCalls } = makeMutation({
      authoritativeStreaming: true,
      metadataIsStreaming: false,
    });
    await expect(mutation.deleteMessage('s1', 'm1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Cannot delete message while streaming',
    });
    await expect(mutation.truncateMessages('s1', 'm1')).rejects.toMatchObject({
      statusCode: 409,
      message: 'Cannot rollback while streaming',
    });
    expect(getMessagesCalls()).toBe(0);
  });

  test('权威流态为 false（旧 metadata 残留 true）⇒ 不被旧标志阻断', async () => {
    const { mutation, getMessagesCalls } = makeMutation({
      authoritativeStreaming: false,
      metadataIsStreaming: true,
    });
    await expect(mutation.deleteMessage('s1', 'm1')).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(mutation.truncateMessages('s1', 'm1')).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(getMessagesCalls()).toBe(2);
  });
});
