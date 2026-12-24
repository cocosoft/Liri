/**
 * DELETE /v1/sessions 收口回归（P0-2，2026-12-20）
 *
 * 修复前：查询串在路由分发前被剥掉（LocalHTTPService.ts:414），handler 调无参
 * `clearAllSessions()` ⇒ `?moduleType=chat` 实际清空**全部**会话（含项目会话），
 * 且 clearAllSessions 不做归属过滤（多租户下可清空他人会话）。
 *
 * 锁定：
 *  ① `?moduleType=chat` 原样透传给 CoreAPI（不再退化为全量清空）；
 *  ② 无/空白 moduleType 仍按旧兼容传 undefined；
 *  ③ SessionLifecycleManager.clearAllSessions 按 moduleType + 当前身份归属过滤。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { ChatSession } from '@modules/session/types/session';
import { DataSessionStatus } from '@openliri/kernel';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { SessionLifecycleManager } from '../../src/chat/services/SessionLifecycleManager';
import type { SessionGateway } from '@modules/session/SessionGateway';
import type { SessionAccessFacade } from '../../src/chat/services/SessionAccessFacade';
import type { HookChainManager } from '../../src/hooks';
import type { MessageService } from '../../src/chat/services/MessageService';

const ALICE: Principal = { tenantId: 'acme', userId: 'alice', roles: ['user'] };
const BOB: Principal = { tenantId: 'acme', userId: 'bob', roles: ['user'] };

let clearCalls: Array<string | undefined> = [];
const coreAPIStub = {
  clearAllSessions: async (moduleType?: string): Promise<void> => {
    clearCalls.push(moduleType);
  },
};
const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  clearCalls = [];
});

const { handleClearAllSessions } =
  await import('../../src/infrastructure/http/handlers/session-handlers');

function makeReq(url: string): http.IncomingMessage {
  return {
    url,
    headers: {},
    method: 'DELETE',
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

const ctx = { broadcastEvent: () => {} } as unknown as HandlerCtx;

async function callClear(url: string): Promise<string> {
  const { res, read } = makeRes();
  await handleClearAllSessions(ctx, makeReq(url), res);
  return read().body;
}

describe('DELETE /v1/sessions：moduleType 查询参数透传（P0-2）', () => {
  test('?moduleType=chat ⇒ 透传 "chat"（不再退化为全量清空）', async () => {
    const body = await callClear('/v1/sessions?moduleType=chat');
    expect(body).toBe('{"success":true}');
    expect(clearCalls).toEqual(['chat']);
  });

  test('无 moduleType ⇒ undefined（保持旧兼容全量清空语义）', async () => {
    await callClear('/v1/sessions');
    expect(clearCalls).toEqual([undefined]);
  });

  test('空白 moduleType ⇒ 按未提供处理（undefined）', async () => {
    await callClear('/v1/sessions?moduleType=%20%20');
    expect(clearCalls).toEqual([undefined]);
  });
});

function makeSession(
  id: string,
  moduleType: string,
  owner?: { tenantId: string; userId: string }
): ChatSession {
  return {
    id,
    title: id,
    state: DataSessionStatus.ACTIVE,
    metadata: {
      title: id,
      moduleType,
      ...(owner ? { owner } : {}),
    },
    messages: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as ChatSession;
}

describe('SessionLifecycleManager.clearAllSessions：模块 + 归属过滤（P0-2）', () => {
  test('仅删除「当前身份 + 指定 moduleType」的会话（内存与持久层一致）', async () => {
    const aliceOwner = { tenantId: 'acme', userId: 'alice' };
    const bobOwner = { tenantId: 'acme', userId: 'bob' };
    const memory = new Map<string, ChatSession>([
      ['alice-chat', makeSession('alice-chat', 'chat', aliceOwner)],
      ['alice-proj', makeSession('alice-proj', 'project', aliceOwner)],
      ['bob-chat', makeSession('bob-chat', 'chat', bobOwner)],
    ]);
    const deleted: string[] = [];
    const stored = [
      { id: 'alice-chat', metadata: { moduleType: 'chat', owner: aliceOwner } },
      {
        id: 'alice-proj',
        metadata: { moduleType: 'project', owner: aliceOwner },
      },
      { id: 'bob-chat', metadata: { moduleType: 'chat', owner: bobOwner } },
    ];
    const lifecycle = new SessionLifecycleManager({
      chatSessions: memory,
      currentSessionIdRef: { get: () => null, set: () => {} },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: new Map(),
      sessionGateway: {
        listSessions: async () => stored,
        deleteSession: async (id: string) => {
          deleted.push(id);
        },
      } as unknown as SessionGateway,
      sessionAccess: {
        trackActivityEnd: () => {},
      } as unknown as SessionAccessFacade,
      hookChainManager: {
        execute: () => {},
      } as unknown as HookChainManager,
      messageService: {} as MessageService,
    });

    await runWithPrincipal(ALICE, () => lifecycle.clearAllSessions('chat'));

    expect(deleted).toEqual(['alice-chat']);
    expect([...memory.keys()].sort()).toEqual(['alice-proj', 'bob-chat']);
  });

  test('P0-F：存量会话缺 metadata.moduleType 时按兼容口径判定（chat 清掉 / legacy project 保留）', async () => {
    const aliceOwner = { tenantId: 'acme', userId: 'alice' };
    const legacyChat = makeSession('legacy-chat', 'chat', aliceOwner);
    delete (legacyChat.metadata as Record<string, unknown>).moduleType;
    const legacyProj = makeSession('legacy-proj', 'project', aliceOwner);
    delete (legacyProj.metadata as Record<string, unknown>).moduleType;
    (legacyProj.metadata as Record<string, unknown>).workspaceId =
      'project-123';
    const memory = new Map<string, ChatSession>([
      ['legacy-chat', legacyChat],
      ['legacy-proj', legacyProj],
    ]);
    const deleted: string[] = [];
    const stored = [
      {
        id: 'legacy-chat',
        metadata: { owner: aliceOwner },
      },
      {
        id: 'legacy-proj',
        metadata: { owner: aliceOwner, workspaceId: 'project-123' },
      },
    ];
    const lifecycle = new SessionLifecycleManager({
      chatSessions: memory,
      currentSessionIdRef: { get: () => null, set: () => {} },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: new Map(),
      sessionGateway: {
        listSessions: async () => stored,
        deleteSession: async (id: string) => {
          deleted.push(id);
        },
      } as unknown as SessionGateway,
      sessionAccess: {
        trackActivityEnd: () => {},
      } as unknown as SessionAccessFacade,
      hookChainManager: {
        execute: () => {},
      } as unknown as HookChainManager,
      messageService: {} as MessageService,
    });

    await runWithPrincipal(ALICE, () => lifecycle.clearAllSessions('chat'));

    expect(deleted).toEqual(['legacy-chat']);
    expect([...memory.keys()]).toEqual(['legacy-proj']);
  });
});

describe('SessionLifecycleManager.clearAllSessions：临时会话 + 失败上抛（SESS-18）', () => {
  function makeLifecycle(opts: {
    memory?: Map<string, ChatSession>;
    stored: Array<{ id: string; metadata: Record<string, unknown> }>;
    failIds?: string[];
    onFilter?: (f: unknown) => void;
  }) {
    const deleted: string[] = [];
    const memory = opts.memory ?? new Map<string, ChatSession>();
    const lifecycle = new SessionLifecycleManager({
      chatSessions: memory,
      currentSessionIdRef: { get: () => null, set: () => {} },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: new Map(),
      sessionGateway: {
        listSessions: async (filter?: unknown) => {
          opts.onFilter?.(filter);
          const includeTemporary =
            (filter as { includeTemporary?: boolean } | undefined)
              ?.includeTemporary === true;
          return includeTemporary
            ? opts.stored
            : opts.stored.filter(
                (s) =>
                  (s.metadata as { temporary?: boolean }).temporary !== true
              );
        },
        deleteSession: async (id: string) => {
          deleted.push(id);
          if (opts.failIds?.includes(id))
            throw new Error(`delete ${id} failed`);
        },
      } as unknown as SessionGateway,
      sessionAccess: {
        trackActivityEnd: () => {},
      } as unknown as SessionAccessFacade,
      hookChainManager: {
        execute: () => {},
      } as unknown as HookChainManager,
      messageService: {} as MessageService,
    });
    return { lifecycle, memory, deleted };
  }

  test('listSessions 显式 includeTemporary: true，临时会话目录一并删除', async () => {
    let receivedFilter: unknown;
    const memory = new Map<string, ChatSession>([
      ['s-chat', makeSession('s-chat', 'chat')],
      ['s-temp', makeSession('s-temp', 'chat')],
    ]);
    const { lifecycle, deleted } = makeLifecycle({
      memory,
      stored: [
        { id: 's-chat', metadata: { moduleType: 'chat' } },
        { id: 's-temp', metadata: { moduleType: 'chat', temporary: true } },
      ],
      onFilter: (f) => {
        receivedFilter = f;
      },
    });

    await lifecycle.clearAllSessions('chat');

    expect(receivedFilter).toEqual({ includeTemporary: true });
    expect(deleted).toEqual(['s-chat', 's-temp']);
    expect(memory.size).toBe(0);
  });

  test('个别删除失败 ⇒ 不吞错（上抛）、其余仍删、失败会话内存态保留', async () => {
    const memory = new Map<string, ChatSession>([
      ['s-bad', makeSession('s-bad', 'chat')],
      ['s-good', makeSession('s-good', 'chat')],
    ]);
    const { lifecycle, deleted } = makeLifecycle({
      memory,
      stored: [
        { id: 's-bad', metadata: { moduleType: 'chat' } },
        { id: 's-good', metadata: { moduleType: 'chat' } },
      ],
      failIds: ['s-bad'],
    });

    await expect(lifecycle.clearAllSessions('chat')).rejects.toThrow(
      /清空会话部分失败/
    );
    expect(deleted).toEqual(['s-bad', 's-good']);
    expect(memory.has('s-bad')).toBe(true);
    expect(memory.has('s-good')).toBe(false);
  });
});
