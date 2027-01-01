import { afterEach, describe, expect, test } from 'bun:test';
import { SessionPruner } from '@modules/session/SessionPruner';
import type { PrunerSessionStorage as SessionStorage } from '@modules/session/SessionPruner';
import { registerPrunedSessionCleanup } from '@modules/session/prunedSessionCleanupPort';

describe('定时修剪项目台账清理端口（Issue #1759）', () => {
  afterEach(() => {
    registerPrunedSessionCleanup(undefined);
  });

  test('prune 删除会话后调用清理端口并传入 session metadata', async () => {
    const deleted: string[] = [];
    const cleaned: Array<{
      id: string;
      metadata: Record<string, unknown> | undefined;
    }> = [];
    registerPrunedSessionCleanup({
      cleanupDeletedSession: async (sessionId, metadata) => {
        cleaned.push({ id: sessionId, metadata });
      },
    });
    const now = Date.now();
    const storage: SessionStorage = {
      saveSession: async () => {},
      loadSession: async (id: string) =>
        ({
          id,
          updatedAt: new Date(now - 40 * 24 * 60 * 60 * 1000),
          metadata: { projectId: 'proj-1', moduleType: 'project' },
        }) as never,
      saveMessage: async () => {},
      loadMessages: async () => [],
      saveMetadata: async () => {},
      loadMetadata: async () => null,
      deleteSession: async (id: string) => {
        deleted.push(id);
      },
      listSessions: async () => ['s-old'],
      sessionExists: async () => true,
      compactSession: async () => {},
    };
    const pruner = new SessionPruner(storage, { maxAgeDays: 30 });
    const result = await pruner.prune();
    expect(result.deletedIds).toEqual(['s-old']);
    expect(deleted).toEqual(['s-old']);
    expect(cleaned).toEqual([
      {
        id: 's-old',
        metadata: { projectId: 'proj-1', moduleType: 'project' },
      },
    ]);
  });

  test('未注册端口时修剪正常完成', async () => {
    const storage: SessionStorage = {
      saveSession: async () => {},
      loadSession: async (id: string) =>
        ({
          id,
          updatedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
        }) as never,
      saveMessage: async () => {},
      loadMessages: async () => [],
      saveMetadata: async () => {},
      loadMetadata: async () => null,
      deleteSession: async () => {},
      listSessions: async () => ['s-old'],
      sessionExists: async () => true,
      compactSession: async () => {},
    };
    const pruner = new SessionPruner(storage, { maxAgeDays: 30 });
    const result = await pruner.prune();
    expect(result.deletedIds).toEqual(['s-old']);
  });
});

