import { describe, expect, it } from 'bun:test';
import { CrashRecoveryManager } from '@modules/session/recovery/CrashRecoveryManager';
import { SessionStatus } from '@modules/session/types/UnifiedSession';
import type { CrashRecoveryStoragePort as UnifiedSessionStorage } from '@modules/session/recovery/CrashRecoveryManager';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';

function createFakeStorage(
  sessions: Map<string, UnifiedSession>
): UnifiedSessionStorage {
  return {
    async createSession(s: UnifiedSession) {
      sessions.set(s.id, s);
      return s.id;
    },
    async getSession(id: string) {
      return sessions.get(id) ?? null;
    },
    async updateSession(s: UnifiedSession) {
      sessions.set(s.id, s);
    },
    async listSessions() {
      return [...sessions.values()].map((s) => ({ ...s }));
    },
  } as unknown as UnifiedSessionStorage;
}

function makeSession(
  id: string,
  status: SessionStatus,
  lastActivityAt: number
): UnifiedSession {
  return {
    id,
    type: 'local' as never,
    title: id,
    createdAt: 1000,
    updatedAt: lastActivityAt,
    lastActivityAt,
    status,
    metadata: {},
  } as UnifiedSession;
}

describe('#2784 cleanShutdown 记录关闭原因', () => {
  it('markCleanShutdown(reason) 记录 lastShutdownReason / lastShutdownAt 供排查', async () => {
    const sessions = new Map<string, UnifiedSession>();
    const now = Date.now();
    sessions.set(
      'active',
      makeSession('active', SessionStatus.ACTIVE, now - 1000)
    );
    const mgr = new CrashRecoveryManager({
      storage: createFakeStorage(sessions),
    });

    const marked = await mgr.markCleanShutdown('daemon_restart');

    expect(marked).toBe(1);
    const saved = sessions.get('active')!;
    expect(saved.metadata.cleanShutdown).toBe(true);
    expect(saved.metadata.lastShutdownReason).toBe('daemon_restart');
    expect(typeof saved.metadata.lastShutdownAt).toBe('string');
  });
});
