import { describe, expect, it } from 'bun:test';
import {
  assertMetadataRevision,
  nextMetadataRevision,
  readMetadataRevision,
  SessionMetadataConflictError,
} from '../../../packages/service/src/session/kernel/SessionMetadataConcurrency';
import { SessionTitling } from '../../../packages/service/src/runtime/api/sessionTitling';

function createTitlingHarness() {
  const memory: any = {
    id: 's-meta',
    title: 't',
    metadata: {
      title: 't',
      tags: [],
      mode: 'default',
      section: 'old',
      metadataRevision: 1,
    },
    updatedAt: new Date(0),
  };
  const stored: any = {
    id: 's-meta',
    title: 't',
    metadata: { ...memory.metadata },
  };
  const updates: any[] = [];
  const chatManager = {
    getSessions: () => [memory],
    getSessionGateway: () => ({
      getSession: async () => stored,
      updateSession: async (next: any) => {
        Object.assign(stored, JSON.parse(JSON.stringify(next)));
        updates.push(JSON.parse(JSON.stringify(next)));
      },
    }),
  };
  const titling = new SessionTitling({
    getChatManager: () => chatManager as never,
  });
  return { titling, memory, stored, updates };
}

describe('会话元数据乐观并发一致性', () => {
  it('revision 读取/递增与冲突错误', () => {
    expect(readMetadataRevision(undefined)).toBe(0);
    expect(readMetadataRevision({ metadataRevision: 3 })).toBe(3);
    expect(readMetadataRevision({ metadataRevision: -1 })).toBe(0);
    expect(nextMetadataRevision(3)).toBe(4);
    expect(() => assertMetadataRevision(2, 3, 's')).toThrow(
      SessionMetadataConflictError
    );
    expect(() => assertMetadataRevision(undefined, 3, 's')).not.toThrow();
  });

  it('expectedRevision 匹配时更新分区并自增内存/持久层 revision', async () => {
    const { titling, memory, stored } = createTitlingHarness();
    await titling.updateSessionMeta('s-meta', {
      section: 'new',
      expectedMetadataRevision: 1,
    });
    expect(memory.metadata.section).toBe('new');
    expect(memory.metadata.metadataRevision).toBe(2);
    expect(stored.metadata.section).toBe('new');
    expect(stored.metadata.metadataRevision).toBe(2);
  });

  it('附件写入同样通过 metadataRevision 乐观并发自增', async () => {
    const { titling, memory, stored } = createTitlingHarness();
    const attachments = [
      {
        type: 'file',
        identityKey: 'k1',
        payload: { path: 'a.txt' },
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    await titling.updateSessionMeta('s-meta', {
      attachments,
      expectedMetadataRevision: 1,
    });
    expect(memory.metadata.attachments).toEqual(attachments);
    expect(stored.metadata.attachments).toEqual(attachments);
    expect(memory.metadata.metadataRevision).toBe(2);
    expect(stored.metadata.metadataRevision).toBe(2);
    await expect(
      titling.updateSessionMeta('s-meta', {
        attachments: null,
        expectedMetadataRevision: 1,
      })
    ).rejects.toBeInstanceOf(SessionMetadataConflictError);
    expect(stored.metadata.attachments).toEqual(attachments);
  });

  it('过期 expectedRevision 409 且不写内存/持久层；清除字段同样走 revision', async () => {
    const { titling, memory, stored } = createTitlingHarness();
    await expect(
      titling.updateSessionMeta('s-meta', {
        section: 'should-not-write',
        expectedMetadataRevision: 0,
      })
    ).rejects.toBeInstanceOf(SessionMetadataConflictError);
    expect(memory.metadata.section).toBe('old');
    expect(memory.metadata.metadataRevision).toBe(1);
    expect(stored.metadata.section).toBe('old');
    expect(stored.metadata.metadataRevision).toBe(1);

    await titling.updateSessionMeta('s-meta', {
      section: null,
      archivedAt: '2026-12-25T00:00:00.000Z',
      expectedMetadataRevision: 1,
    });
    expect(memory.metadata.section).toBeUndefined();
    expect(stored.metadata.section).toBeUndefined();
    expect(stored.metadata.archivedAt).toBe('2026-12-25T00:00:00.000Z');
    expect(memory.metadata.metadataRevision).toBe(2);
    expect(stored.metadata.metadataRevision).toBe(2);
  });
});
