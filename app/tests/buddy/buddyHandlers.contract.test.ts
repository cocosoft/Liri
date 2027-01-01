/**
 * Buddy HTTP Handler 契约回归（2026-12-25，评估报告 P1-04/P1-08）。
 *
 * 回归点：
 * - 依赖失败被 catch 成 200 `null` / 全 0 / 空日志，前端误以为"未孵化/没有数据"；
 * - `/v1/buddy/dreams` 读旧 JSONL 日志，与 DB 梦境周期口径分叉。
 */
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';

function createRes(): {
  res: http.ServerResponse;
  body: () => string;
  status: () => number;
} {
  const out = { body: '', status: 0 };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    body: () => out.body,
    status: () => out.status,
  };
}

const ctx = {
  sendError: (res: http.ServerResponse, _err: unknown, status = 500) => {
    res.writeHead(status);
    res.end(
      JSON.stringify({ error: { code: 'internal_error', message: 'x' } })
    );
  },
  readRequestBody: async () => '{}',
  checkFilePathPermission: async () => ({ allowed: true }),
  broadcastEvent: () => {},
} as unknown as HandlerCtx;

const queryDreamCyclesSpy = spyOn(CoreAPIImpl.prototype, 'queryDreamCycles');
const getBuddyOpsPortSpy = spyOn(CoreAPIImpl.prototype, 'getBuddyOpsPort');

afterAll(() => {
  queryDreamCyclesSpy.mockRestore();
  getBuddyOpsPortSpy.mockRestore();
});

const {
  handleGetBuddy,
  handleGetBuddyStats,
  handleGetDreamLogs,
  handleBuddyInteract,
  handleUpdateBuddyCompanion,
} = await import('../../src/infrastructure/http/handlers/buddy-handlers');

describe('Buddy HTTP Handler 契约', () => {
  it('getBuddyCompanion 抛错时返回 500，而不是 200 null', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          getBuddyCompanion: async () => {
            throw new Error('config read failed');
          },
        }) as never
    );
    const out = createRes();
    await handleGetBuddy(ctx, {} as http.IncomingMessage, out.res);
    expect(out.status()).toBe(500);
  });

  it('读取成长状态抛错时返回 500，而不是 200 全 0', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          loadBuddyGrowthState: async () => {
            throw new Error('growth file unreadable');
          },
        }) as never
    );
    const out = createRes();
    await handleGetBuddyStats(ctx, {} as http.IncomingMessage, out.res);
    expect(out.status()).toBe(500);
  });

  it('queryDreamCycles 抛错时 /dreams 返回 500，而不是 200 空列表', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          getBuddyDreamLogs: async () => ({ logs: [], total: 0 }),
        }) as never
    );
    queryDreamCyclesSpy.mockRejectedValue(new Error('db unavailable'));
    const out = createRes();
    await handleGetDreamLogs(
      ctx,
      { url: '/v1/buddy/dreams', headers: {} } as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(500);
  });

  it('/v1/buddy/dreams 从 DB 梦境周期映射日志与统计（单一真相源）', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          getBuddyDreamLogs: async () => ({ logs: [], total: 0 }),
        }) as never
    );
    queryDreamCyclesSpy.mockResolvedValue({
      cycles: [
        {
          cycleId: 'cycle-2',
          startedAt: 2000,
          completedAt: 2500,
          status: 'completed',
          sessionsProcessed: 3,
          insights: ['洞察A', '洞察B'],
          errors: [],
        },
        {
          cycleId: 'cycle-1',
          startedAt: 1000,
          completedAt: 1500,
          status: 'skipped',
          sessionsProcessed: 0,
          insights: [],
          errors: [],
        },
      ],
      stats: { completed: 3, failed: 1 },
    } as never);

    const out = createRes();
    await handleGetDreamLogs(
      ctx,
      {
        url: '/v1/buddy/dreams?limit=10&offset=0&type=dream%3Acompleted',
        headers: {},
      } as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(200);
    const data = JSON.parse(out.body()) as {
      logs: Array<{
        id: string;
        type: string;
        sessionsCount: number;
        insightsGenerated: number;
      }>;
      total: number;
      stats: {
        totalCompleted: number;
        totalFailed: number;
        totalSessions: number;
        totalInsights: number;
        lastDreamAt: number | null;
      };
    };
    expect(data.logs).toHaveLength(1);
    expect(data.logs[0]!.id).toBe('cycle-2');
    expect(data.logs[0]!.type).toBe('dream:completed');
    expect(data.logs[0]!.sessionsCount).toBe(3);
    expect(data.logs[0]!.insightsGenerated).toBe(2);
    expect(data.stats.totalCompleted).toBe(3);
    expect(data.stats.totalFailed).toBe(1);
    expect(data.stats.totalSessions).toBe(3);
    expect(data.stats.totalInsights).toBe(2);
    expect(data.stats.lastDreamAt).toBe(2500);
  });

  it('/v1/buddy/dreams 将 limit/offset/type 下推为 DB 查询并返回全量统计', async () => {
    const calls: Array<Record<string, unknown>> = [];
    queryDreamCyclesSpy.mockImplementation(async (filter) => {
      calls.push(filter as Record<string, unknown>);
      if (calls.length === 1) {
        return {
          cycles: [
            {
              cycleId: 'c-global',
              startedAt: 3000,
              completedAt: 3000,
              status: 'completed',
              sessionsProcessed: 1,
              insights: [],
              errors: [],
            },
          ],
          stats: {
            completed: 5,
            partial: 1,
            failed: 1,
            skipped: 1,
            total: 8,
            totalSessions: 10,
            totalInsights: 4,
          },
        } as never;
      }
      return {
        cycles: [
          {
            cycleId: 'c-page',
            startedAt: 2000,
            completedAt: 2000,
            status: 'completed',
            sessionsProcessed: 2,
            insights: ['洞察'],
            errors: [],
          },
        ],
        stats: { completed: 5, partial: 1 },
      } as never;
    });

    const out = createRes();
    await handleGetDreamLogs(
      ctx,
      {
        url: '/v1/buddy/dreams?limit=2&offset=1&type=dream%3Acompleted',
        headers: {},
      } as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(200);
    const data = JSON.parse(out.body()) as {
      logs: Array<{ id: string }>;
      total: number;
      stats: {
        totalCompleted: number;
        totalSessions: number;
        totalInsights: number;
        lastDreamAt: number | null;
      };
    };
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      limit: 2,
      offset: 1,
      statusIn: ['completed', 'partial'],
    });
    expect(data.logs.map((entry) => entry.id)).toEqual(['c-page']);
    expect(data.total).toBe(6);
    expect(data.stats.totalCompleted).toBe(5);
    expect(data.stats.totalSessions).toBe(10);
    expect(data.stats.totalInsights).toBe(4);
    expect(data.stats.lastDreamAt).toBe(3000);
  });

  it('/v1/buddy/stats 的 dreamsCompleted 与 DB 梦境周期口径一致', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          loadBuddyGrowthState: async () => ({
            interactionCount: 4,
            totalCompleted: 2,
            experience: 123,
          }),
        }) as never
    );
    queryDreamCyclesSpy.mockResolvedValue({
      cycles: [],
      stats: { completed: 7, failed: 1 },
    } as never);
    const out = createRes();
    await handleGetBuddyStats(ctx, {} as http.IncomingMessage, out.res);
    expect(out.status()).toBe(200);
    const data = JSON.parse(out.body()) as {
      interactions: number;
      dreamsCompleted: number;
      totalXp: number;
    };
    expect(data.interactions).toBe(4);
    expect(data.dreamsCompleted).toBe(7);
    expect(data.totalXp).toBe(123);
  });

  it('POST /v1/buddy/interact 透传 locale 并返回本地化消息', async () => {
    let seenLocale: string | undefined;
    let seenAction: string | undefined;
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          getBuddyCompanion: async () => ({ name: 'Contract' }),
          executeBuddyInteraction: async (
            _companion: unknown,
            action: string,
            locale?: string
          ) => {
            seenAction = action;
            seenLocale = locale;
            return { response: '它想起：偏好' };
          },
        }) as never
    );
    const out = createRes();
    await handleBuddyInteract(
      {
        ...ctx,
        readRequestBody: async () =>
          JSON.stringify({ action: 'talk', locale: 'zh-CN' }),
      } as HandlerCtx,
      {} as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(200);
    expect(seenAction).toBe('talk');
    expect(seenLocale).toBe('zh-CN');
    expect(JSON.parse(out.body()).message).toBe('它想起：偏好');
  });

  it('POST /v1/buddy/interact 缺少 action 返回 400', async () => {
    const out = createRes();
    await handleBuddyInteract(
      {
        ...ctx,
        readRequestBody: async () => JSON.stringify({ locale: 'zh' }),
      } as HandlerCtx,
      {} as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(400);
  });

  it('POST /v1/buddy/interact 无伙伴时按 locale 返回提示', async () => {
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          getBuddyCompanion: async () => null,
        }) as never
    );
    const enOut = createRes();
    await handleBuddyInteract(
      {
        ...ctx,
        readRequestBody: async () =>
          JSON.stringify({ action: 'talk', locale: 'en-US' }),
      } as HandlerCtx,
      {} as http.IncomingMessage,
      enOut.res
    );
    expect(enOut.status()).toBe(200);
    expect(JSON.parse(enOut.body()).message).toBe('No companion hatched yet');

    const zhOut = createRes();
    await handleBuddyInteract(
      {
        ...ctx,
        readRequestBody: async () =>
          JSON.stringify({ action: 'talk', locale: 'zh-CN' }),
      } as HandlerCtx,
      {} as http.IncomingMessage,
      zhOut.res
    );
    expect(zhOut.status()).toBe(200);
    expect(JSON.parse(zhOut.body()).message).toBe('暂无 Buddy');
  });

  it('POST /v1/buddy/interact 非法 JSON 返回 400', async () => {
    const out = createRes();
    await handleBuddyInteract(
      {
        ...ctx,
        readRequestBody: async () => '{bad-json',
      } as HandlerCtx,
      {} as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(400);
  });

  it('PATCH /v1/buddy/companion 非法 JSON 返回 400', async () => {
    let called = false;
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          updateBuddyCompanion: async () => {
            called = true;
            return { ok: true, companion: {} };
          },
        }) as never
    );
    const out = createRes();
    await handleUpdateBuddyCompanion(
      {
        ...ctx,
        readRequestBody: async () => '{bad-json',
      } as HandlerCtx,
      {} as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(400);
    expect(called).toBe(false);
  });

  it('PATCH /v1/buddy/companion 非对象 body 返回 400，不调用端口', async () => {
    let called = false;
    getBuddyOpsPortSpy.mockImplementation(
      async () =>
        ({
          updateBuddyCompanion: async () => {
            called = true;
            return { ok: true, companion: {} };
          },
        }) as never
    );
    const out = createRes();
    await handleUpdateBuddyCompanion(
      { ...ctx, readRequestBody: async () => 'null' } as HandlerCtx,
      {} as http.IncomingMessage,
      out.res
    );
    expect(out.status()).toBe(400);
    expect(called).toBe(false);
  });
});
