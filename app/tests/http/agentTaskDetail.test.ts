/**
 * Agent 任务详情端点契约（issue #180）
 *
 * 锁住：
 * - `/output`：文件优先、metadata.result 回退、任务不存在 404；
 * - `/logs`：不存在 404、读取异常 500、包含 metadata.result 与 error；
 * - `/chat`：未实现明确返回 501 not_implemented，不再伪 200。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type http from 'http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let stateById = new Map<string, Record<string, unknown>>();
let getStateError: Error | null = null;

const coreApiStub = {
  getTaskOpsPort: async () => ({
    getTaskState: async (id: string) => {
      if (getStateError) throw getStateError;
      return stateById.get(id) ?? null;
    },
  }),
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const {
  handleGetAgentTaskOutput,
  handleGetAgentTaskLogs,
  handleAgentTaskChat,
} = await import('../../src/infrastructure/http/handlers/agent2-handlers');

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败不影响断言
    }
  }
});

beforeEach(() => {
  stateById = new Map();
  getStateError = null;
});

function makeReq(
  method = 'GET',
  url = '/v1/agents/tasks/task-x'
): http.IncomingMessage {
  return { method, url, headers: {} } as unknown as http.IncomingMessage;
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

describe('handleGetAgentTaskOutput（issue #180）', () => {
  test('outputFile 为空时回退 metadata.result', async () => {
    stateById.set('task-x', {
      id: 'task-x',
      status: 'completed',
      outputFile: '',
      metadata: { agentTask: true, result: '最终结果文本' },
    });
    const captured = makeRes();
    await handleGetAgentTaskOutput(ctx, makeReq(), captured.res, 'task-x');

    expect(captured.status()).toBe(200);
    expect(JSON.parse(captured.body())).toBe('最终结果文本');
  });

  test('outputFile 存在时优先读取文件内容', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-task-output-'));
    tempDirs.push(dir);
    const file = join(dir, 'out.txt');
    writeFileSync(file, '文件输出', 'utf-8');
    stateById.set('task-x', {
      id: 'task-x',
      status: 'completed',
      outputFile: file,
      metadata: { agentTask: true, result: 'metadata 输出' },
    });
    const captured = makeRes();
    await handleGetAgentTaskOutput(ctx, makeReq(), captured.res, 'task-x');

    expect(captured.status()).toBe(200);
    expect(JSON.parse(captured.body())).toBe('文件输出');
  });

  test('任务不存在返回 404', async () => {
    const captured = makeRes();
    await handleGetAgentTaskOutput(ctx, makeReq(), captured.res, 'missing');

    expect(captured.status()).toBe(404);
    expect(JSON.parse(captured.body()).error.code).toBe('not_found');
  });
});

describe('handleGetAgentTaskLogs（issue #180）', () => {
  test('任务不存在返回 404', async () => {
    const captured = makeRes();
    await handleGetAgentTaskLogs(ctx, makeReq(), captured.res, 'missing');

    expect(captured.status()).toBe(404);
    expect(JSON.parse(captured.body()).error.code).toBe('not_found');
  });

  test('包含 metadata.result 与 error 行', async () => {
    stateById.set('task-x', {
      id: 'task-x',
      status: 'failed',
      type: 'local_agent',
      description: '日志任务',
      outputFile: '',
      error: 'boom',
      metadata: { agentTask: true, result: '第一条结果\n第二条结果' },
    });
    const captured = makeRes();
    await handleGetAgentTaskLogs(ctx, makeReq(), captured.res, 'task-x');

    expect(captured.status()).toBe(200);
    const logs = JSON.parse(captured.body()) as string[];
    expect(logs[0]).toContain('日志任务');
    expect(logs).toContain('第一条结果');
    expect(logs).toContain('第二条结果');
    expect(logs).toContain('Error: boom');
  });

  test('读取状态异常返回 500 而非伪 200', async () => {
    getStateError = new Error('db failed');
    const captured = makeRes();
    await handleGetAgentTaskLogs(ctx, makeReq(), captured.res, 'task-x');

    expect(captured.status()).toBe(500);
    expect(JSON.parse(captured.body()).error.code).toBe('internal_error');
  });
});

describe('handleAgentTaskChat（issue #180）', () => {
  test('未实现明确返回 501 not_implemented', async () => {
    const captured = makeRes();
    await handleAgentTaskChat(ctx, makeReq('POST'), captured.res, 'task-x');

    expect(captured.status()).toBe(501);
    const body = JSON.parse(captured.body());
    expect(body.error.code).toBe('not_implemented');
    expect(body.error.message).not.toContain('Agent未响应');
  });
});
