/**
 * 2026-12-02：研究模式可中止（POST /v1/research/stop）。
 *
 * 背景：`/v1/research/start` 采用 fire-and-forget，编排内部用的是一个**永不 abort**
 * 的 AbortController，前端也没有任何停止入口 ⇒ 用户只能等它跑完（或超时）。
 *
 * 本用例锁住三件事：
 *   ① start 持有可中止句柄，stop 能把它 abort 掉（幂等：无任务 ⇒ stopped:false）；
 *   ② 中止后编排以 `pdca:stage:fail { status: cancelled }` 收口（不是 failed/completed）；
 *   ③ 中止不会被 `_critique` 的「批评失败 ⇒ 降级通过」吞掉。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';

import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

interface EmittedEvent {
  event: string;
  ids: Record<string, unknown>;
  data: Record<string, unknown>;
}

let emitted: EmittedEvent[] = [];

/** 假 AI 流：每 10ms 产出一个 chunk，最长 ~500ms；中止后下一次循环即抛 AbortError */
function makeSlowStream() {
  return (async function* () {
    for (let i = 0; i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      yield { content: 'x' };
    }
  })();
}

const taskOps = {
  emitPdcaLiveEvent: async (
    event: string,
    ids: Record<string, unknown>,
    data: Record<string, unknown>
  ) => {
    emitted.push({ event, ids, data });
  },
  recordPitfall: async () => undefined,
};

const aiOps = {
  createAiService: async () => ({ stream: makeSlowStream }),
  resolveRoleModel: async () => '',
};

const queryOps = {
  /** 只走 callModel，验证中止信号能穿透到生成器 */
  runCompetitiveOrchestration: async (
    _description: string,
    signal: AbortSignal,
    cfg: {
      callModel: (
        messages: unknown[],
        signal: AbortSignal
      ) => AsyncGenerator<{ content: string }>;
    }
  ) => {
    const chunks: string[] = [];
    for await (const chunk of cfg.callModel([], signal)) {
      chunks.push(chunk.content);
    }
    return {
      content: chunks.join(''),
      success: true,
      approved: [],
      rejected: [],
      candidates: [],
      stats: {
        totalTokens: 0,
        totalDurationMs: 0,
        candidateCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
      },
    };
  },
};

const coreAPIStub = {
  getTaskOpsPort: async () => taskOps,
  getAiOpsPort: async () => aiOps,
  getQueryOpsPort: async () => queryOps,
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  emitted = [];
});

const { handleResearchStart, handleResearchStatus, handleResearchStop } =
  await import('../../src/infrastructure/http/handlers/research-handlers');

function makeReq(body: Record<string, unknown>): http.IncomingMessage {
  const bodyJson = JSON.stringify(body);
  return {
    url: '/v1/research/stop',
    headers: {},
    method: 'POST',
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(bodyJson));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

/** GET /v1/research/status?sessionId=…（url 含 query，handler 自行解析） */
function makeStatusReq(sessionId?: string): http.IncomingMessage {
  return {
    url: sessionId
      ? `/v1/research/status?sessionId=${encodeURIComponent(sessionId)}`
      : '/v1/research/status',
    headers: {},
    method: 'GET',
    on: () => undefined,
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    on: () => undefined,
    write: () => true,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('研究模式中止', () => {
  test('① start → stop ⇒ abort 并下发 cancelled 终态', async () => {
    const startRes = makeRes();
    await handleResearchStart(
      makeReq({ description: '写一个计划', sessionId: 's-1' }),
      startRes.res
    );
    expect(startRes.status()).toBe(202);
    const taskId = JSON.parse(startRes.body()).taskId as string;
    expect(taskId.startsWith('research_')).toBe(true);

    await sleep(30); // 让生成器至少跑过一轮 chunk
    const stopRes = makeRes();
    await handleResearchStop(makeReq({ sessionId: 's-1' }), stopRes.res);

    expect(stopRes.status()).toBe(200);
    expect(JSON.parse(stopRes.body())).toMatchObject({
      sessionId: 's-1',
      stopped: true,
      taskId,
    });

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event === 'pdca:stage:fail' &&
          e.ids.taskId === taskId &&
          e.data.status === 'cancelled'
      )
    );
  });

  test('② 无进行中任务 ⇒ stopped:false（幂等，不报错）', async () => {
    const res = makeRes();
    await handleResearchStop(makeReq({ sessionId: 's-none' }), res.res);

    expect(res.status()).toBe(200);
    expect(JSON.parse(res.body())).toMatchObject({
      sessionId: 's-none',
      stopped: false,
    });
  });

  test('③ 缺 sessionId ⇒ 400', async () => {
    const res = makeRes();
    await handleResearchStop(makeReq({}), res.res);

    expect(res.status()).toBe(400);
  });

  test('⑤ status：无任务 ⇒ running:false；进行中 ⇒ running:true + taskId', async () => {
    const idle = makeRes();
    await handleResearchStatus(makeStatusReq('s-status'), idle.res);
    expect(idle.status()).toBe(200);
    expect(JSON.parse(idle.body())).toEqual({
      sessionId: 's-status',
      running: false,
    });

    const startRes = makeRes();
    await handleResearchStart(
      makeReq({ description: '状态查询', sessionId: 's-status' }),
      startRes.res
    );
    const taskId = JSON.parse(startRes.body()).taskId as string;

    const running = makeRes();
    await handleResearchStatus(makeStatusReq('s-status'), running.res);
    expect(JSON.parse(running.body())).toEqual({
      sessionId: 's-status',
      running: true,
      taskId,
    });
  });

  test('⑥ 缺 sessionId 的 status ⇒ 400', async () => {
    const res = makeRes();
    await handleResearchStatus(makeStatusReq(), res.res);
    expect(res.status()).toBe(400);
  });

  test('⑦ 中止并收口后 status 回到 running:false（刷新后不再显示停止入口）', async () => {
    const startRes = makeRes();
    await handleResearchStart(
      makeReq({ description: '恢复判据', sessionId: 's-status-2' }),
      startRes.res
    );
    await sleep(20);
    await handleResearchStop(
      makeReq({ sessionId: 's-status-2' }),
      makeRes().res
    );

    // 句柄清理在 runResearchTask 的 finally 中完成 ⇒ 轮询到 running:false 为止
    const statusOf = async () => {
      const res = makeRes();
      await handleResearchStatus(makeStatusReq('s-status-2'), res.res);
      return JSON.parse(res.body()) as { running: boolean };
    };
    const deadline = Date.now() + 3000;
    let last = await statusOf();
    while (last.running && Date.now() < deadline) {
      await sleep(10);
      last = await statusOf();
    }

    expect(last).toEqual({ sessionId: 's-status-2', running: false });
  });

  test('④ 中止后同一会话可再次启动（句柄已释放）', async () => {
    const first = makeRes();
    await handleResearchStart(
      makeReq({ description: 'a', sessionId: 's-2' }),
      first.res
    );
    await sleep(20);
    await handleResearchStop(makeReq({ sessionId: 's-2' }), makeRes().res);

    // 等 runResearchTask 的 finally 清理（cancelled 已下发）
    await waitFor(() =>
      emitted.some(
        (e) => e.event === 'pdca:stage:fail' && e.data.status === 'cancelled'
      )
    );

    const second = makeRes();
    await handleResearchStart(
      makeReq({ description: 'b', sessionId: 's-2' }),
      second.res
    );
    expect(second.status()).toBe(202);

    await handleResearchStop(makeReq({ sessionId: 's-2' }), makeRes().res);
    await waitFor(
      () =>
        emitted.filter(
          (e) => e.event === 'pdca:stage:fail' && e.data.status === 'cancelled'
        ).length >= 2
    );
  });
});
