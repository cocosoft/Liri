import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { forkSessionFrom } from '@modules/session/gateway/forkSession';
import {
  canUseSessionAsSideChatSource,
  nextSideChatTitle,
} from '@modules/session/gateway/sideChatPolicy';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';
import { handleCreateSideChat } from '../../src/infrastructure/http/handlers/session-sidechat-handler';

describe('sidechat 生命周期策略（Issue #56）', () => {
  test('允许普通会话作为来源，拒绝 sideChat 来源', () => {
    expect(canUseSessionAsSideChatSource({ metadata: {} })).toBe(true);
    expect(canUseSessionAsSideChatSource(null)).toBe(false);
    expect(
      canUseSessionAsSideChatSource({ metadata: { sideChat: true } })
    ).toBe(false);
  });

  test('默认标题按父会话未归档侧会话数量递增，忽略已归档/其他父会话', () => {
    const sessions = [
      {
        title: '侧边对话',
        metadata: { parentSessionId: 'p1', sideChat: true },
      },
      {
        title: '侧边对话 (1)',
        metadata: { parentSessionId: 'p1', sideChat: true },
      },
      {
        title: '归档的',
        metadata: {
          parentSessionId: 'p1',
          sideChat: true,
          archivedAt: '2026-12-27T00:00:00Z',
        },
      },
      { title: '别的父', metadata: { parentSessionId: 'p2', sideChat: true } },
      { title: '普通分支', metadata: { parentSessionId: 'p1' } },
    ];
    expect(nextSideChatTitle({ sourceId: 'p1', sessions })).toBe(
      '侧边对话 (2)'
    );
    // Issue #1686：used=false 的空白未使用侧会话不占标题序号（未提供 used 视为已使用）
    expect(
      nextSideChatTitle({
        sourceId: 'p1',
        sessions: [
          {
            id: 'blank',
            title: '侧边对话',
            used: false,
            metadata: { parentSessionId: 'p1', sideChat: true },
          },
          {
            id: 'used',
            title: '侧边对话 (1)',
            used: true,
            metadata: { parentSessionId: 'p1', sideChat: true },
          },
        ],
      })
    ).toBe('侧边对话 (1)');
    expect(nextSideChatTitle({ sourceId: 'p1', sessions: [] })).toBe(
      '侧边对话'
    );
    expect(
      nextSideChatTitle({
        sourceId: 'p1',
        sessions: [],
        titlePrefix: 'Side chat',
      })
    ).toBe('Side chat');
  });

  test('forkSessionFrom 拒绝从 sidechat 嵌套创建侧会话', async () => {
    const result = await forkSessionFrom(
      's-side',
      { sideChat: true },
      {
        getSession: async () =>
          ({ id: 's-side', metadata: { sideChat: true } }) as UnifiedSession,
        createSession: async () => {
          throw new Error('should not create child');
        },
        deleteSession: async () => {},
      }
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('side conversation');
  });
});

describe('sidechat HTTP handler（Issue #56）', () => {
  const calls: Array<{ sourceId: string; options: Record<string, unknown> }> =
    [];
  let sourceSession: unknown = { id: 'p1', metadata: {} };
  let sessions: unknown[] = [];
  let sourceEvents: unknown[] = [{ type: 'turn/start', seq: 1 }];
  let sideEvents: Record<string, unknown[]> = {};

  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    getSession: async () => sourceSession,
    getSessionEvents: async (id: string) => ({
      events: id === 'p1' ? sourceEvents : (sideEvents[id] ?? []),
      tailSeq: 1,
    }),
    listSessions: async () => sessions,
    forkSession: async (sourceId: string, options: Record<string, unknown>) => {
      calls.push({ sourceId, options });
      return {
        success: true,
        session: { id: 'child-1', title: options.childTitle },
        boundary: 3,
        copied: 3,
      };
    },
  };
  const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );

  afterAll(() => {
    getCoreAPISpy.mockRestore();
  });
  beforeEach(() => {
    calls.length = 0;
    sourceSession = { id: 'p1', metadata: {} };
    sessions = [];
    sourceEvents = [{ type: 'turn/start', seq: 1 }];
    sideEvents = {};
  });

  function harness(body: Record<string, unknown>) {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => JSON.stringify(body),
      broadcastEvent: () => {},
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = { method: 'POST', headers: {} } as http.IncomingMessage;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (chunk?: string) => {
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse;
    return {
      run: () => handleCreateSideChat(ctx, req, res, 'p1'),
      getStatus: () => status,
      getPayload: () => payload,
    };
  }

  test('Issue #1585 空会话（无 turn/start）⇒ 409 sidechat_no_started_turn，不调用 fork', async () => {
    sourceEvents = [];
    const h = harness({});
    await h.run();
    expect(h.getStatus()).toBe(409);
    expect(JSON.parse(h.getPayload())).toMatchObject({
      error: {
        code: 'sidechat_no_started_turn',
      },
    });
    expect(h.getPayload()).toContain('还没有开始的轮次');
    expect(calls).toHaveLength(0);
  });

  test('来源为 sidechat ⇒ 400，不调用 fork', async () => {
    sourceSession = { id: 'p1', metadata: { sideChat: true } };
    const h = harness({});
    await h.run();
    expect(h.getStatus()).toBe(400);
    expect(h.getPayload()).toContain('sidechat');
    expect(calls).toHaveLength(0);
  });

  test('未传 childTitle ⇒ 按现有侧会话序号生成默认标题', async () => {
    sessions = [
      {
        title: '侧边对话',
        metadata: { parentSessionId: 'p1', sideChat: true },
      },
    ];
    const h = harness({ titlePrefix: 'Side chat' });
    await h.run();
    expect(h.getStatus()).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({
      sideChat: true,
      defaultChildTitle: 'Side chat (1)',
    });
    expect(calls[0]?.options.childTitle).toBeUndefined();
  });

  test('Issue #1686 空白未使用侧会话不占用默认标题序号，已用侧会话仍计数', async () => {
    sessions = [
      {
        id: 'side-blank',
        title: '侧边对话',
        metadata: { parentSessionId: 'p1', sideChat: true, seedLength: 0 },
      },
      {
        id: 'side-used',
        title: '侧边对话 (1)',
        metadata: { parentSessionId: 'p1', sideChat: true, seedLength: 0 },
      },
    ];
    sideEvents = {
      'side-blank': [],
      'side-used': [
        {
          type: 'user/message',
          seq: 1,
          data: { content: 'hi', messageId: 'u1' },
        },
      ],
    };
    const h = harness({ titlePrefix: 'Side chat' });
    await h.run();
    expect(h.getStatus()).toBe(201);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options).toMatchObject({
      sideChat: true,
      defaultChildTitle: 'Side chat (1)',
    });
    expect(calls[0]?.options.childTitle).toBeUndefined();
  });

  test('显式 childTitle 优先于默认标题', async () => {
    const h = harness({ childTitle: '自定义侧会话' });
    await h.run();
    expect(calls[0]?.options.childTitle).toBe('自定义侧会话');
  });
});
