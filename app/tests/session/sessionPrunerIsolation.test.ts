/**
 * 2027-01-01 issue #2864 回归：
 * - SessionPruner 走当前 principal 的 scoped storage；
 * - 删除前按 owner 过滤（本地身份保持放行）；
 * - 权威活跃探针（ChatManager.isSessionStreaming 等）优先于 updatedAt 时间窗。
 */
import '@modules/session/SessionManager';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { SessionPruner } from '@modules/session/SessionPruner';
import { SessionGateway } from '@modules/session/SessionGateway';
import type { SessionStorage } from '@modules/session/SessionStorage';
import type { Session } from '@modules/session/models/Session';

const DAY = 24 * 60 * 60 * 1000;
const ALICE: Principal = { tenantId: 'acme', userId: 'alice', roles: ['user'] };
const BOB: Principal = { tenantId: 'acme', userId: 'bob', roles: ['user'] };

type Owner = { tenantId: string; userId: string };

function makeSession(
  id: string,
  updatedAt: number,
  owner?: Owner
): Session {
  return {
    id,
    updatedAt: new Date(updatedAt),
    metadata: owner ? { owner } : {},
  } as unknown as Session;
}

class MemoryPrunerStorage implements SessionStorage {
  sessions = new Map<string, Session>();
  deleted: string[] = [];

  listSessions = async (): Promise<string[]> => [...this.sessions.keys()];
  loadSession = async (sessionId: string): Promise<Session | null> =>
    this.sessions.get(sessionId) ?? null;
  deleteSession = async (sessionId: string): Promise<void> => {
    this.deleted.push(sessionId);
    this.sessions.delete(sessionId);
  };
  saveSession = async (): Promise<void> => {};
  saveMessage = async (): Promise<void> => {};
  loadMessages = async (): Promise<never[]> => [];
  saveMetadata = async (): Promise<void> => {};
  loadMetadata = async (): Promise<null> => null;
  sessionExists = async (): Promise<boolean> => false;
  compactSession = async (): Promise<void> => {};

  put(session: Session): void {
    this.sessions.set(session.id, session);
  }
}

describe('SessionPruner 隔离（Issue #2864）', () => {
  it('按当前 principal 的 owner 过滤，不删除其他租户/无归属会话', async () => {
    const old = Date.now() - 40 * DAY;
    const storage = new MemoryPrunerStorage();
    storage.put(makeSession('alice-old', old, { tenantId: 'acme', userId: 'alice' }));
    storage.put(makeSession('bob-old', old, { tenantId: 'acme', userId: 'bob' }));
    storage.put(makeSession('orphan-old', old));
    const pruner = new SessionPruner(storage, { maxAgeDays: 30 });

    const result = await runWithPrincipal(ALICE, () => pruner.prune());

    expect(result.deletedIds).toEqual(['alice-old']);
    expect(storage.deleted).toEqual(['alice-old']);
    expect([...storage.sessions.keys()]).toEqual(['bob-old', 'orphan-old']);
  });

  it('权威活跃探针判定活跃时，即使 updatedAt 超龄也保留', async () => {
    const old = Date.now() - 40 * DAY;
    const storage = new MemoryPrunerStorage();
    storage.put(makeSession('old-idle', old, { tenantId: 'acme', userId: 'alice' }));
    storage.put(makeSession('old-active', old, { tenantId: 'acme', userId: 'alice' }));
    const pruner = new SessionPruner(
      storage,
      { maxAgeDays: 30 },
      undefined,
      { isSessionActive: (id) => id === 'old-active' }
    );

    const result = await runWithPrincipal(ALICE, () => pruner.prune());

    expect(result.deletedIds).toEqual(['old-idle']);
    expect([...storage.sessions.keys()]).toEqual(['old-active']);
  });

  it('getStorage 返回当前身份存储时，只修剪该分区会话', async () => {
    const old = Date.now() - 40 * DAY;
    const shared = new MemoryPrunerStorage();
    shared.put(makeSession('shared-old', old));
    const scoped = new MemoryPrunerStorage();
    scoped.put(
      makeSession('alice-old', old, { tenantId: 'acme', userId: 'alice' })
    );
    const pruner = new SessionPruner(
      shared,
      { maxAgeDays: 30 },
      undefined,
      { getStorage: async () => scoped }
    );

    const result = await runWithPrincipal(ALICE, () => pruner.prune());

    expect(result.deletedIds).toEqual(['alice-old']);
    expect(scoped.deleted).toEqual(['alice-old']);
    expect(shared.deleted).toEqual([]);
    expect(shared.sessions.has('shared-old')).toBe(true);
  });
});

describe('SessionGateway.pruneNow 租户分区与活跃保护（Issue #2864）', () => {
  const prevDataDir = process.env.LIRI_DATA_DIR;
  let dataDir = '';
  let gateway: SessionGateway | null = null;

  afterEach(async () => {
    if (gateway) {
      await gateway.close();
      gateway = null;
    }
    if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevDataDir;
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('租户 A 修剪只删除自己的非活跃旧会话，不影响 B/本地与自己的活跃会话', async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'pruner-scope-'));
    process.env.LIRI_DATA_DIR = dataDir;
    gateway = new SessionGateway().wireWithFullServices({
      prunerOptions: { maxAgeDays: 30, activeBufferMinutes: 60 },
    });
    const old = Date.now() - 40 * DAY;

    const createOld = async (principal: Principal | null, title: string) => {
      const mk = async () => {
        const created = await gateway!.createSession({ title });
        await gateway!.updateSession(
          { ...created, updatedAt: old, lastActivityAt: old },
          { touch: false }
        );
        return created.id;
      };
      return principal ? runWithPrincipal(principal, mk) : mk();
    };

    const aliceIdle = await createOld(ALICE, 'alice-idle');
    const aliceActive = await createOld(ALICE, 'alice-active');
    const bobIdle = await createOld(BOB, 'bob-idle');
    const localIdle = await createOld(null, 'local-idle');
    gateway.setSessionActiveProbe((id) => id === aliceActive);

    const result = await runWithPrincipal(ALICE, () => gateway!.pruneNow());

    expect(result?.deletedIds).toEqual([aliceIdle]);
    expect(
      await runWithPrincipal(ALICE, () => gateway!.getSession(aliceIdle))
    ).toBeNull();
    expect(
      await runWithPrincipal(ALICE, () => gateway!.getSession(aliceActive))
    ).not.toBeNull();
    expect(
      await runWithPrincipal(BOB, () => gateway!.getSession(bobIdle))
    ).not.toBeNull();
    expect(await gateway.getSession(localIdle)).not.toBeNull();
  });
});
