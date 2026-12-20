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
});
