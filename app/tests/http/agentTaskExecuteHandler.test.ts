/**
 * Agent 任务执行 HTTP 契约（issue #135）
 *
 * 锁住：
 * - 页面仅传 `name` 时后端回退出非空 `prompt`（AgentTool 必填）；
 * - `subagentType` / `type`、`model`、`runInBackground`、`priority`、`metadata` 透传；
 * - 响应返回持久化后的 `AgentTask` 形状（含 id/name/status/created_at），不是 AgentResult；
 * - 非法请求返回 400 且不调用执行入口。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let capturedParams: unknown[] = [];
let executeCalls = 0;
let stateById = new Map<string, Record<string, unknown>>();

const coreApiStub = {
  executeAgentTask: async (params: unknown) => {
    executeCalls += 1;
    capturedParams.push(params);
    return {
      agentId: 'task-135',
      content: '',
      state: 'running',
      summary: { durationMs: 0, tokensUsed: 0 },
    };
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

const { handleExecuteAgentTask, parseAgentTaskExecuteRequest } =
  await import('../../src/infrastructure/http/handlers/agent1-handlers');

beforeEach(() => {
  capturedParams = [];
  executeCalls = 0;
  stateById = new Map();
});

function makeReq(body: string): http.IncomingMessage {
  return {
    method: 'POST',
    url: '/v1/agents/tasks/execute',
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

function makeCtx(raw: string) {
  return {
    readRequestBody: async () => raw,
    broadcastEvent: () => {},
  } as never;
}

describe('parseAgentTaskExecuteRequest（issue #135）', () => {
  test('仅传 name ⇒ description 与 prompt 均回退为 name', () => {
    const parsed = parseAgentTaskExecuteRequest({ name: '分析日志' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.description).toBe('分析日志');
      expect(parsed.value.prompt).toBe('分析日志');
      expect(parsed.value.runInBackground).toBe(false);
    }
  });

  test('同时提交 name 与 description ⇒ 显式 description 优先（issue #2520）', () => {
    const parsed = parseAgentTaskExecuteRequest({
      name: '修复登录',
      description: '详细描述：修复 token 刷新逻辑',
      prompt: '执行修复',
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.description).toBe('详细描述：修复 token 刷新逻辑');
      expect(parsed.value.prompt).toBe('执行修复');
    }
  });

  test('完整字段映射：subagentType/type、model、runInBackground、priority、metadata', () => {
    const parsed = parseAgentTaskExecuteRequest({
      name: '巡检',
      prompt: '执行巡检任务',
      subagentType: 'security',
      model: 'deepseek-v4-pro',
      runInBackground: true,
      priority: 'high',
      metadata: { source: 'test' },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.prompt).toBe('执行巡检任务');
      expect(parsed.value.subagentType).toBe('security');
      expect(parsed.value.model).toBe('deepseek-v4-pro');
      expect(parsed.value.runInBackground).toBe(true);
      expect(parsed.value.priority).toBe('high');
      expect(parsed.value.metadata).toEqual({ source: 'test' });
    }
  });

  test('兼容旧字段 type 作为 subagentType', () => {
    const parsed = parseAgentTaskExecuteRequest({
      name: '巡检',
      type: 'backend',
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.subagentType).toBe('backend');
  });

  test('空/空白名称、非法字段类型返回失败', () => {
    const invalid: unknown[] = [
      {},
      { name: '   ' },
      { name: 123 },
      { name: 'x', metadata: [] },
      { name: 'x', priority: 'urgent' },
      { name: 'x', runInBackground: 'yes' },
      { name: 'x', model: 42 },
    ];
    for (const input of invalid) {
      expect(parseAgentTaskExecuteRequest(input).ok).toBe(false);
    }
  });
});

describe('handleExecuteAgentTask（issue #135）', () => {
  test('返回持久化后的 AgentTask 形状，并透传回退 prompt 与后台执行', async () => {
    stateById.set('task-135', {
      id: 'task-135',
      status: 'running',
      description: '分析日志',
      type: 'local_agent',
      startTime: 1700000000000,
      tokenCount: 0,
      metadata: { agentTask: true, priority: 'high' },
    });
    const captured = makeRes();
    await handleExecuteAgentTask(
      makeCtx(
        JSON.stringify({
          name: '分析日志',
          runInBackground: true,
          priority: 'high',
        })
      ),
      makeReq(''),
      captured.res
    );

    expect(captured.status()).toBe(200);
    const body = JSON.parse(captured.body());
    expect(body.id).toBe('task-135');
    expect(body.name).toBe('分析日志');
    expect(body.status).toBe('running');
    expect(body.created_at).toBe(1700000000000);
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]).toMatchObject({
      description: '分析日志',
      prompt: '分析日志',
      runInBackground: true,
      priority: 'high',
    });
  });

  test('非法 JSON 返回 400 且不执行', async () => {
    const captured = makeRes();
    await handleExecuteAgentTask(
      makeCtx('{bad json'),
      makeReq(''),
      captured.res
    );
    expect(captured.status()).toBe(400);
    expect(executeCalls).toBe(0);
  });

  test('缺少任务描述返回 400 且不执行', async () => {
    const captured = makeRes();
    await handleExecuteAgentTask(
      makeCtx(JSON.stringify({ prompt: '   ' })),
      makeReq(''),
      captured.res
    );
    expect(captured.status()).toBe(400);
    expect(executeCalls).toBe(0);
  });
});
