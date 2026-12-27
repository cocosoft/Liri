/**
 * Agent 控制/更新接口请求体校验（issue #338）
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let stateById = new Map<string, Record<string, unknown>>();
const updateCalls: unknown[] = [];
const pauseCalls: unknown[] = [];

const coreApiStub = {
  getTaskOpsPort: async () => ({
    getTaskState: async (id: string) => stateById.get(id) ?? null,
    updateAgentTask: async (id: string, patch: unknown) => {
      updateCalls.push({ id, patch });
      return stateById.get(id) ?? null;
    },
  }),
  getToolsPort: async () => ({
    setSpawnPaused: (...args: unknown[]) => {
      pauseCalls.push(args);
      return { paused: true };
    },
  }),
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { handleUpdateAgentTask } =
  await import('../../src/infrastructure/http/handlers/agent2-handlers');
const { handlePauseAgentSpawn } =
  await import('../../src/infrastructure/http/handlers/agent-control-handlers');

beforeEach(() => {
  stateById = new Map([
    [
      'agent-1',
      {
        id: 'agent-1',
        type: 'local_agent',
        status: 'running',
        description: '原任务',
        metadata: { agentTask: true },
      },
    ],
  ]);
  updateCalls.length = 0;
  pauseCalls.length = 0;
});

function makeReq(raw: string): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/v1/agents/tasks/agent-1',
    headers: {},
    body: raw,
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
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
      return res;
    },
    headersSent: false,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

function makeCtx(raw: string) {
  return {
    readRequestBody: async () => raw,
    sendError: (res: http.ServerResponse, err: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'internal_error', message: String(err) },
        })
      );
    },
  } as never;
}

describe('Agent 控制/更新非法 JSON（issue #338）', () => {
  test('handleUpdateAgentTask 非法 JSON / 非对象返回 400 且不写库', async () => {
    for (const raw of ['{bad', '[]', '"str"']) {
      const captured = makeRes();
      await handleUpdateAgentTask(
        makeCtx(raw),
        makeReq(raw),
        captured.res,
        'agent-1'
      );
      expect(captured.status()).toBe(400);
      expect(JSON.parse(captured.body()).error.code).toBe('bad_request');
    }
    expect(updateCalls).toEqual([]);
  });

  test('handlePauseAgentSpawn 非法 JSON / 非对象返回 400 且不暂停', async () => {
    for (const raw of ['{bad', '[]']) {
      const captured = makeRes();
      await handlePauseAgentSpawn(makeCtx(raw), makeReq(raw), captured.res);
      expect(captured.status()).toBe(400);
      expect(JSON.parse(captured.body()).error.code).toBe('bad_request');
    }
    expect(pauseCalls).toEqual([]);
  });

  test('合法 JSON 仍正常工作', async () => {
    const updateRes = makeRes();
    await handleUpdateAgentTask(
      makeCtx(JSON.stringify({ name: '新任务名' })),
      makeReq(''),
      updateRes.res,
      'agent-1'
    );
    expect(updateRes.status()).toBe(200);
    expect(updateCalls).toHaveLength(1);

    const pauseRes = makeRes();
    await handlePauseAgentSpawn(
      makeCtx(JSON.stringify({ reason: '维护' })),
      makeReq(''),
      pauseRes.res
    );
    expect(pauseRes.status()).toBe(200);
    expect(pauseCalls).toHaveLength(1);
  });
});
