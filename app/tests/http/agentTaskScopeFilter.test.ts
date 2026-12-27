/**
 * Agent 任务单条接口域过滤（issue #232）
 *
 * 列表已按 `metadata.agentTask===true || type==='local_agent'` 过滤，单条接口必须一致：
 * 非 Agent 任务统一 404 且不触发写操作；Agent 任务正常放行。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let stateById = new Map<string, Record<string, unknown>>();
const updateCalls: string[] = [];
const deleteCalls: string[] = [];
const auditCalls: string[] = [];
const cancelCalls: string[] = [];
const recoverCalls: string[] = [];

const coreApiStub = {
  getTaskOpsPort: async () => ({
    getTaskState: async (id: string) => stateById.get(id) ?? null,
    updateAgentTask: async (id: string) => {
      updateCalls.push(id);
      return stateById.get(id) ?? null;
    },
    deleteAgentTask: async (id: string) => {
      deleteCalls.push(id);
      return stateById.has(id);
    },
    queryTaskAuditLogs: async (id: string) => {
      auditCalls.push(id);
      return [];
    },
    recoverLostTask: async (id: string) => {
      recoverCalls.push(id);
      return false;
    },
  }),
  getAgentProgress: async (id: string) => {
    const state = stateById.get(id);
    if (!state || state.type !== 'local_agent') return undefined;
    return { agentId: id, state: 'running', progress: 50, message: 'run' };
  },
  cancelAgentTask: async (id: string) => {
    cancelCalls.push(id);
    return true;
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { handleGetAgentProgress, isAgentTaskState } =
  await import('../../src/infrastructure/http/handlers/agent1-handlers');
const {
  handleUpdateAgentTask,
  handleDeleteAgentTask,
  handleGetAgentTaskState,
  handleGetAgentTaskAudit,
  handleGetAgentTaskLogs,
  handleGetAgentTaskOutput,
  handleRecoverAgentTask,
  handleCancelAgentTask,
} = await import('../../src/infrastructure/http/handlers/agent2-handlers');

beforeEach(() => {
  stateById = new Map([
    [
      'proj-1',
      {
        id: 'proj-1',
        type: 'local_bash',
        status: 'running',
        description: '项目任务',
        metadata: {},
      },
    ],
    [
      'agent-1',
      {
        id: 'agent-1',
        type: 'local_agent',
        status: 'running',
        description: 'Agent 任务',
        metadata: { agentTask: true },
      },
    ],
    [
      'legacy-agent',
      {
        id: 'legacy-agent',
        type: 'local_agent',
        status: 'completed',
        description: '旧 Agent 任务',
        metadata: {},
      },
    ],
  ]);
  updateCalls.length = 0;
  deleteCalls.length = 0;
  auditCalls.length = 0;
  cancelCalls.length = 0;
  recoverCalls.length = 0;
});

function makeReq(body = ''): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/v1/agents/tasks/x',
    headers: {},
    body,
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

function makeCtx(raw = '{}') {
  return {
    readRequestBody: async () => raw,
    broadcastEvent: () => {},
    sendError: (res: http.ServerResponse, err: unknown) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    },
  } as never;
}

describe('isAgentTaskState（issue #232）', () => {
  test('metadata.agentTask 或 type=local_agent 均判定为 Agent 任务', () => {
    expect(isAgentTaskState({ type: 'local_agent', metadata: {} })).toBe(true);
    expect(
      isAgentTaskState({ type: 'note', metadata: { agentTask: true } })
    ).toBe(true);
    expect(isAgentTaskState({ type: 'local_bash', metadata: {} })).toBe(false);
  });
});

describe('非 Agent 任务单条接口统一 404（issue #232）', () => {
  const taskId = 'proj-1';

  test('运行中的 Agent 任务不可删除，终态任务可删除（issue #443）', async () => {
    const runningRes = makeRes();
    await handleDeleteAgentTask(
      makeCtx(),
      makeReq(),
      runningRes.res,
      'agent-1'
    );
    expect(runningRes.status()).toBe(409);
    expect(deleteCalls).toEqual([]);

    const terminalRes = makeRes();
    await handleDeleteAgentTask(
      makeCtx(),
      makeReq(),
      terminalRes.res,
      'legacy-agent'
    );
    expect(terminalRes.status()).toBe(200);
    expect(deleteCalls).toEqual(['legacy-agent']);
  });

  test('GET state/logs/output 返回 404', async () => {
    for (const handler of [
      handleGetAgentTaskState,
      handleGetAgentTaskLogs,
      handleGetAgentTaskOutput,
    ]) {
      const captured = makeRes();
      await handler(makeCtx(), makeReq(), captured.res, taskId);
      expect(captured.status()).toBe(404);
    }
  });

  test('PUT/DELETE 返回 404 且不触发写操作', async () => {
    const putRes = makeRes();
    await handleUpdateAgentTask(
      makeCtx(JSON.stringify({ name: '改名' })),
      makeReq(),
      putRes.res,
      taskId
    );
    expect(putRes.status()).toBe(404);

    const delRes = makeRes();
    await handleDeleteAgentTask(makeCtx(), makeReq(), delRes.res, taskId);
    expect(delRes.status()).toBe(404);

    expect(updateCalls).toEqual([]);
    expect(deleteCalls).toEqual([]);
  });

  test('audit/recover/cancel 返回 404 且不触发底层调用', async () => {
    const auditRes = makeRes();
    await handleGetAgentTaskAudit(makeCtx(), makeReq(), auditRes.res, taskId);
    expect(auditRes.status()).toBe(404);

    const recRes = makeRes();
    await handleRecoverAgentTask(makeCtx(), makeReq(), recRes.res, taskId);
    expect(recRes.status()).toBe(404);

    const cancelRes = makeRes();
    await handleCancelAgentTask(makeCtx(), makeReq(), cancelRes.res, taskId);
    expect(cancelRes.status()).toBe(404);

    expect(auditCalls).toEqual([]);
    expect(recoverCalls).toEqual([]);
    expect(cancelCalls).toEqual([]);
  });

  test('progress 对非 Agent/不存在任务返回 404', async () => {
    const nonAgentRes = makeRes();
    await handleGetAgentProgress(makeCtx(), makeReq(), nonAgentRes.res, taskId);
    expect(nonAgentRes.status()).toBe(404);

    const missingRes = makeRes();
    await handleGetAgentProgress(
      makeCtx(),
      makeReq(),
      missingRes.res,
      'missing'
    );
    expect(missingRes.status()).toBe(404);
  });
});

describe('Agent 任务正常放行（issue #232）', () => {
  test('state 与 legacy local_agent 可读取', async () => {
    for (const id of ['agent-1', 'legacy-agent']) {
      const captured = makeRes();
      await handleGetAgentTaskState(makeCtx(), makeReq(), captured.res, id);
      expect(captured.status()).toBe(200);
    }
  });

  test('progress 对 Agent 任务正常返回', async () => {
    const captured = makeRes();
    await handleGetAgentProgress(makeCtx(), makeReq(), captured.res, 'agent-1');
    expect(captured.status()).toBe(200);
    expect(JSON.parse(captured.body()).agentId).toBe('agent-1');
  });
});
