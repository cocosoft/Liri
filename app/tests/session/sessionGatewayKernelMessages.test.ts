/**
 * 阶段 P3：SessionGateway.getMessages 可选内核读钩子测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionGateway } from '@modules/session/SessionGateway';
import { setSessionGatewayKernelReadProvider } from '@modules/session';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import {
  MessageRole,
  MessageType,
  type UnifiedMessage,
} from '@modules/session/types/UnifiedMessage';
import {
  SessionStatus,
  SessionType,
  type UnifiedSession,
} from '@modules/session/types/UnifiedSession';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-kernel-msgs-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setSessionGatewayKernelReadProvider(null);
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function msg(id: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId: 's1',
    type: MessageType.USER,
    role: MessageRole.USER,
    content,
    timestamp: 1000,
  };
}

function kernelSessionFixture(id: string): UnifiedSession {
  return {
    id,
    type: SessionType.CHAT,
    title: `Kernel ${id}`,
    createdAt: 100,
    updatedAt: 200,
    lastActivityAt: 200,
    status: SessionStatus.IDLE,
    metadata: { title: `Kernel ${id}` },
  };
}

describe('SessionGateway 内核消息读取钩子（P3）', () => {
  test('钩子返回数组 ⇒ 内核接管并透传分页选项', async () => {
    const root = newRoot();
    const seen: Array<{ sessionId: string; options?: unknown }> = [];
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        getMessages: async (sessionId, options) => {
          seen.push({ sessionId, options });
          return [msg('k1', 'from-kernel')];
        },
      },
    });
    const list = await gateway.getMessages('s1', { limit: 5, offset: 1 });
    expect(list.map((m) => [m.id, m.content])).toEqual([['k1', 'from-kernel']]);
    expect(seen).toEqual([
      { sessionId: 's1', options: { limit: 5, offset: 1 } },
    ]);
  });

  test('全局提供器（生产启动注册路径）在无显式配置时生效', async () => {
    const root = newRoot();
    setSessionGatewayKernelReadProvider(() => ({
      getMessages: async () => [msg('g1', 'from-global-provider')],
    }));
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
    });
    const list = await gateway.getMessages('s-any');
    expect(list.map((m) => [m.id, m.content])).toEqual([
      ['g1', 'from-global-provider'],
    ]);
  });

  test('listSessions 合并后统一应用 SessionFilter（内核状态覆盖后筛选一致）', async () => {
    const root = newRoot();
    const kernelSession = kernelSessionFixture('s-kernel-idle');
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { listSessions: async () => [kernelSession] },
    });
    const all = await gateway.listSessions();
    expect(all.map((s) => s.id)).toEqual(['s-kernel-idle']);
    const active = await gateway.listSessions({
      status: SessionStatus.ACTIVE,
    });
    expect(active).toEqual([]);
    const idle = await gateway.listSessions({ status: SessionStatus.IDLE });
    expect(idle.map((s) => s.id)).toEqual(['s-kernel-idle']);
  });

  test('listSessions 内核钩子：合并去重（内核字段覆盖）、排序与异常回退', async () => {
    const root = newRoot();
    const kernelSession: UnifiedSession = {
      id: 's-kernel',
      type: SessionType.CHAT,
      title: 'Kernel Title',
      createdAt: 100,
      updatedAt: 200,
      lastActivityAt: 200,
      status: SessionStatus.IDLE,
      metadata: { title: 'Kernel Title', messageCount: 2, roundCount: 1 },
    };
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        listSessions: async () => [
          kernelSession,
          {
            ...kernelSession,
            id: 's-overlap',
            title: 'Kernel Overlap',
            metadata: { title: 'Kernel Overlap', messageCount: 3 },
          },
        ],
      },
    });
    const legacy = await gateway.createSession({ title: 'Legacy Session' });
    await gateway.createSession({ title: 'Overlap Legacy' });
    const listed = await gateway.listSessions();
    const ids = listed.map((s) => s.id);
    expect(ids).toContain('s-kernel');
    expect(ids).toContain(legacy.id);
    const kernelEntry = listed.find((s) => s.id === 's-kernel');
    expect(kernelEntry?.title).toBe('Kernel Title');
    expect(kernelEntry?.lastActivityAt).toBe(200);

    const badGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        listSessions: async () => {
          throw new Error('kernel list boom');
        },
      },
    });
    const fallback = await badGateway.listSessions();
    expect(fallback.some((s) => s.id === 's-kernel')).toBe(false);

    const nullGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { listSessions: async () => null },
    });
    const legacyOnly = await nullGateway.listSessions();
    expect(legacyOnly.some((s) => s.id === 's-kernel')).toBe(false);
    void legacy;
  });

  test('listLiteSessions 内核钩子：合并内核轻量摘要、排序与异常回退', async () => {
    const root = newRoot();
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        listLiteSessions: async () => [
          {
            id: 's-lite-kernel',
            title: 'Lite Kernel',
            status: 'idle',
            updatedAt: '2026-12-22T00:00:02.000Z',
          },
        ],
      },
    });
    const lite = await gateway.listLiteSessions();
    expect(lite.map((s) => s.id)).toContain('s-lite-kernel');
    expect(lite.find((s) => s.id === 's-lite-kernel')?.title).toBe(
      'Lite Kernel'
    );

    const badGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        listLiteSessions: async () => {
          throw new Error('lite boom');
        },
      },
    });
    const fallback = await badGateway.listLiteSessions();
    expect(fallback.some((s) => s.id === 's-lite-kernel')).toBe(false);

    const nullGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { listLiteSessions: async () => null },
    });
    const legacyOnly = await nullGateway.listLiteSessions();
    expect(legacyOnly.some((s) => s.id === 's-lite-kernel')).toBe(false);
  });

  test('searchSessions 内核钩子：命中合并、异常/null 回退旧存储', async () => {
    const root = newRoot();
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchSessions: async (query) =>
          query === 'kernel-hit' ? [kernelSessionFixture('s-kernel-hit')] : [],
      },
    });
    const hits = await gateway.searchSessions('kernel-hit');
    expect(hits.map((s) => s.id)).toEqual(['s-kernel-hit']);

    const badGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchSessions: async () => {
          throw new Error('search boom');
        },
      },
    });
    const fallback = await badGateway.searchSessions('kernel-hit');
    expect(fallback.some((s) => s.id === 's-kernel-hit')).toBe(false);

    const nullGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { searchSessions: async () => null },
    });
    const legacyOnly = await nullGateway.searchSessions('kernel-hit');
    expect(legacyOnly.some((s) => s.id === 's-kernel-hit')).toBe(false);
  });

  test('searchMessagesFTS 内核钩子：命中合并、meta 合并与异常/null 回退', async () => {
    const root = newRoot();
    const kernelHit = {
      document: {
        id: 'msg_kernel-1',
        title: '',
        content: 'kernel message',
        category: 'message',
        timestamp: 123,
        metadata: { messageId: 'kernel-1', sessionId: 's-kernel' },
      },
      score: 2,
      snippet: 'kernel message',
    };
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchMessagesFTS: async (query) =>
          query === 'kernel'
            ? {
                results: [kernelHit],
                meta: { skippedShards: 1, timedOut: true },
              }
            : null,
      },
    });
    const withMeta = await gateway.searchMessagesFTSWithMeta('kernel');
    expect(withMeta.results.map((r) => r.document.id)).toContain(
      'msg_kernel-1'
    );
    expect(withMeta.meta.timedOut).toBe(true);
    expect(
      (await gateway.searchMessagesFTS('kernel')).some(
        (r) => r.document.id === 'msg_kernel-1'
      )
    ).toBe(true);
    expect(await gateway.searchMessagesFTS('miss')).toEqual([]);

    const badGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchMessagesFTS: async () => {
          throw new Error('fts boom');
        },
      },
    });
    const fallback = await badGateway.searchMessagesFTSWithMeta('kernel');
    expect(fallback.results.some((r) => r.document.id === 'msg_kernel-1')).toBe(
      false
    );
  });

  test('内核承载会话的陈旧旧搜索命中被剔除（会话搜索与消息 FTS）', async () => {
    const root = newRoot();
    const legacy = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
    });
    const session = await legacy.createSession({ title: 'legacy stale title' });
    await legacy.sendMessage(session.id, {
      ...msg('m-stale', 'stale unique token'),
      sessionId: session.id,
      type: MessageType.USER,
      role: MessageRole.USER,
    });
    expect(
      (await legacy.searchSessions('legacy stale')).map((s) => s.id)
    ).toContain(session.id);
    expect(
      (await legacy.searchMessagesFTS('stale unique')).length
    ).toBeGreaterThan(0);

    const kernel = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchSessions: async () => [],
        searchMessagesFTS: async () => ({
          results: [],
          meta: { skippedShards: 0, timedOut: false },
        }),
        isKernelSession: async (id) => id === session.id,
      },
    });
    expect(await kernel.searchSessions('legacy stale')).toEqual([]);
    expect(await kernel.searchMessagesFTS('stale unique')).toEqual([]);
  });

  test('内核会话搜索命中合并旧存储归属等元数据（避免多租户过滤误丢）', async () => {
    const root = newRoot();
    let searchKernel = false;
    let createdId = '';
    const gateway: SessionGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchSessions: async (query) => {
          if (!searchKernel || query !== 'new-kernel-title') return [];
          return [
            {
              ...kernelSessionFixture(createdId),
              title: 'New Kernel Title',
              metadata: { title: 'New Kernel Title' },
            },
          ];
        },
      },
    });
    const created = await gateway.createSession({ title: 'Old Title' });
    createdId = created.id;
    await gateway.updateSession({
      ...created,
      metadata: {
        ...created.metadata,
        owner: { tenantId: 't1', userId: 'u1' },
        workspaceId: 'proj-1',
      },
    });
    searchKernel = true;
    const hits = await gateway.searchSessions('new-kernel-title');
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('New Kernel Title');
    expect(hits[0].metadata?.workspaceId).toBe('proj-1');
    expect(hits[0].metadata?.owner).toEqual({
      tenantId: 't1',
      userId: 'u1',
    });
  });

  test('非本地租户：内核 FTS 接收 scopedIds 且越界内核结果被丢弃', async () => {
    const root = newRoot();
    let capturedAllowed: Set<string> | undefined;
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        searchMessagesFTS: async (_query, options) => {
          capturedAllowed = options?.allowedSessionIds;
          return {
            results: [
              {
                document: {
                  id: 'msg_secret',
                  title: '',
                  content: 'secret',
                  category: 'message',
                  timestamp: 1,
                  metadata: {
                    messageId: 'secret',
                    sessionId: 's-other-tenant',
                  },
                },
                score: 1,
                snippet: 'secret',
              },
            ],
            meta: { skippedShards: 0, timedOut: false },
          };
        },
      },
    });
    const { runWithPrincipal } =
      await import('@openliri/kernel/identity/requestScope.js');
    const results = await runWithPrincipal(
      { tenantId: 'acme', userId: 'bob', roles: ['user'] },
      () => gateway.searchMessagesFTS('secret')
    );
    expect(capturedAllowed).toBeInstanceOf(Set);
    expect(capturedAllowed?.size).toBe(0);
    expect(results).toEqual([]);

    // 调用方传入 allowedSessionIds 也不能绕过租户可访问集合交集
    capturedAllowed = undefined;
    const resultsWithScope = await runWithPrincipal(
      { tenantId: 'acme', userId: 'bob', roles: ['user'] },
      () =>
        gateway.searchMessagesFTS(
          'secret',
          undefined,
          undefined,
          new Set(['s-caller-scope'])
        )
    );
    const scopedAllowed = capturedAllowed as Set<string> | undefined;
    expect(scopedAllowed).toBeInstanceOf(Set);
    expect(scopedAllowed?.size).toBe(0);
    expect(resultsWithScope).toEqual([]);
  });

  test('getSessionStats 内核钩子：单会话优先内核统计，全局避免双计', async () => {
    const root = newRoot();
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        getSessionStats: async (sessionId) =>
          sessionId === undefined || sessionId === 's-k'
            ? {
                totalSessions: 1,
                activeSessions: 1,
                archivedSessions: 0,
                averageSessionDuration: 0,
                totalMessages: 7,
                sessions: ['s-k'],
              }
            : null,
      },
    });
    const single = await gateway.getSessionStats('s-k');
    expect(single.totalMessages).toBe(7);
    const global = await gateway.getSessionStats();
    expect(global.totalMessages).toBe(7);
    expect(global.sessions).toContain('s-k');
  });

  test('Transcript 查询内核兜底：无旧 transcript 时从内核消息统计/搜索', async () => {
    const root = newRoot();
    const gateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        isKernelSession: async (id) => id === 's-tr',
        getMessages: async () => [
          {
            ...msg('m1', 'kernel transcript hit'),
            sessionId: 's-tr',
          },
        ],
      },
    });
    const stats = await gateway.getTranscriptStats('s-tr');
    expect(stats?.totalMessages).toBe(1);
    const results = await gateway.searchTranscript('s-tr', 'transcript hit');
    expect(results[0]?.entries.length).toBe(1);
    const transcript = await gateway.loadTranscript('s-tr');
    expect(transcript?.entries.length).toBe(1);
    expect(transcript?.sessionId).toBe('s-tr');
  });

  test('钩子返回 null 或抛错 ⇒ 回退旧存储', async () => {
    const root = newRoot();
    const nullGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: { getMessages: async () => null },
    });
    expect(await nullGateway.getMessages('s-none')).toEqual([]);

    const throwGateway = new SessionGateway({
      storageConfig: { type: StorageType.FILESYSTEM, basePath: root },
      kernelRead: {
        getMessages: async () => {
          throw new Error('kernel read boom');
        },
      },
    });
    expect(await throwGateway.getMessages('s-none')).toEqual([]);
  });
});
