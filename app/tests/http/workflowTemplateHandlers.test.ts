/**
 * 工作流模板 HTTP Handler（Phase 3 Task 3-3）：
 * 非法 steps → 400；expectedUpdatedAt 冲突 → 409；删除不存在 → 404；validate → 200 校验结果。
 *
 * 手法：spyOn(`getCoreAPI`) + 动态导入 handler（同 project-files-sandbox-selfheal.test.ts）。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

const existingTemplate = {
  id: 'user_1',
  name: '原模板',
  description: '',
  category: 'custom',
  steps: [{ id: 'a', name: 'A', description: 'A', type: 'auto', tool: 'grep' }],
  author: 'user',
  isPublic: false,
  usageCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

let getImpl: (id: string) => Promise<unknown> = async () => null;
let removeImpl: (id: string) => Promise<boolean> = async () => false;
const runCalls: unknown[][] = [];

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getWorkflowTemplateStore: async () => ({
      get: (id: string) => getImpl(id),
      remove: (id: string) => removeImpl(id),
    }),
    runWorkflowTemplate: async (
      templateId: string,
      params: Record<string, unknown>,
      sessionId?: string
    ) => {
      runCalls.push([templateId, params, sessionId]);
      return { kind: 'completed', completedSteps: ['a'] };
    },
  }),
} as never);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const {
  handleCreateWorkflowTemplate,
  handleDeleteWorkflowTemplate,
  handleRunWorkflowTemplate,
  handleUpdateWorkflowTemplate,
  handleValidateWorkflowTemplate,
} =
  await import('../../src/infrastructure/http/handlers/workflow-template-handlers');

function makeReq(): http.IncomingMessage {
  return {
    url: '/v1/workflows/templates',
    method: 'POST',
    headers: {},
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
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
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

function makeCtx(body: unknown): HandlerCtx {
  return {
    readRequestBody: async () => JSON.stringify(body),
  } as unknown as HandlerCtx;
}

describe('workflow-template HTTP handlers', () => {
  test('create：steps 结构非法（重复 id）⇒ 400 + errors', async () => {
    const out = makeRes();
    await handleCreateWorkflowTemplate(
      makeCtx({
        name: 'bad',
        steps: [
          { id: 'a', name: 'A', description: 'A', type: 'auto' },
          { id: 'a', name: 'B', description: 'B', type: 'auto' },
        ],
      }),
      makeReq(),
      out.res
    );
    const res = out.read();
    expect(res.status).toBe(400);
    const error = res.body.error as { message?: string; details?: string[] };
    expect(error.message).toContain('Invalid template steps');
    expect(Array.isArray(error.details)).toBe(true);
  });

  test('update：expectedUpdatedAt 失配 ⇒ 409 workflow_template_conflict', async () => {
    getImpl = async () => existingTemplate;
    const out = makeRes();
    await handleUpdateWorkflowTemplate(
      makeCtx({ name: '改名', expectedUpdatedAt: 'stale-version' }),
      makeReq(),
      out.res,
      'user_1'
    );
    const res = out.read();
    expect(res.status).toBe(409);
    expect((res.body.error as { code?: string }).code).toBe(
      'workflow_template_conflict'
    );
  });

  test('delete：模板不存在 ⇒ 404', async () => {
    removeImpl = async () => false;
    const out = makeRes();
    await handleDeleteWorkflowTemplate(
      makeCtx({}),
      makeReq(),
      out.res,
      'user_1'
    );
    expect(out.read().status).toBe(404);
  });

  test('validate：返回 valid/errors（无步骤数组 ⇒ 不通过）', async () => {
    const out = makeRes();
    await handleValidateWorkflowTemplate(
      makeCtx({ steps: 'not-array' }),
      makeReq(),
      out.res
    );
    const res = out.read();
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(false);
    expect(Array.isArray(res.body.errors)).toBe(true);
  });

  test('run：透传 params 与 sessionId（用于新 run 事件落会话）', async () => {
    runCalls.length = 0;
    const out = makeRes();
    await handleRunWorkflowTemplate(
      makeCtx({ params: { x: 1 }, sessionId: 's-1' }),
      makeReq(),
      out.res,
      'user_1'
    );
    expect(out.read().status).toBe(200);
    expect(runCalls).toEqual([['user_1', { x: 1 }, 's-1']]);
  });

  test('run：params 为数组 ⇒ 400 且不执行（issue #2519）', async () => {
    runCalls.length = 0;
    const out = makeRes();
    await handleRunWorkflowTemplate(
      makeCtx({ params: [] }),
      makeReq(),
      out.res,
      'user_1'
    );
    expect(out.read().status).toBe(400);
    expect(runCalls).toHaveLength(0);
  });
});
