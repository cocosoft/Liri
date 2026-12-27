/**
 * Agent 任务取消接口语义（issue #136）
 *
 * 锁住：
 * - 成功返回 200，且 coreAPI.cancelAgentTask 收到正确 taskId；
 * - 任务不存在返回 404；
 * - 任务存在但已终态/不可取消返回 409；
 * - 不再出现 200 + `{ success: false }` 的假成功。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let cancelResult = false;
let cancelCalls: string[] = [];
let stateById = new Map<string, Record<string, unknown>>();

const coreApiStub = {
  cancelAgentTask: async (taskId: string) => {
    cancelCalls.push(taskId);
    return cancelResult;
  },
  getTaskOpsPort: async () => ({
    getTaskState: async (id: string) => stateById.get(id) ?? null,
  }),
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { handleCancelAgentTask } =
  await import('../../src/infrastructure/http/handlers/agent2-handlers');

beforeEach(() => {
  cancelResult = false;
  cancelCalls = [];
  stateById = new Map();
});

function makeReq(): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/v1/agents/tasks/task-136/cancel',
    headers: {},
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

const ctx = { readRequestBody: async () => '' } as never;

describe('handleCancelAgentTask（issue #136）', () => {
  test('取消成功返回 200 与 success:true', async () => {
    cancelResult = true;
    stateById.set('task-136', {
      id: 'task-136',
      type: 'local_agent',
      status: 'running',
      metadata: { agentTask: true },
    });
    const captured = makeRes();
    await handleCancelAgentTask(ctx, makeReq(), captured.res, 'task-136');

    expect(captured.status()).toBe(200);
    expect(JSON.parse(captured.body())).toEqual({
      success: true,
      taskId: 'task-136',
    });
    expect(cancelCalls).toEqual(['task-136']);
  });

  test('任务不存在返回 404', async () => {
    const captured = makeRes();
    await handleCancelAgentTask(ctx, makeReq(), captured.res, 'missing');

    expect(captured.status()).toBe(404);
    expect(JSON.parse(captured.body()).error.code).toBe('not_found');
  });

  test('已终态/不可取消任务返回 409', async () => {
    stateById.set('task-136', {
      id: 'task-136',
      type: 'local_agent',
      status: 'completed',
      metadata: { agentTask: true },
    });
    const captured = makeRes();
    await handleCancelAgentTask(ctx, makeReq(), captured.res, 'task-136');

    expect(captured.status()).toBe(409);
    expect(JSON.parse(captured.body()).error.code).toBe('conflict');
  });
});
