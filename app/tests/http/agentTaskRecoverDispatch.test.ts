/**
 * #2565：POST /v1/agents/tasks/:id/recover 在重置 LOST→PENDING 后按原 taskId 重新入队。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

interface FakeRes {
  statusCode: number;
  body: string;
}

let state: Record<string, unknown> | null = null;
const dispatched: Array<Record<string, unknown>> = [];

const coreApiStub = {
  getTaskOpsPort: async () => ({
    getTaskState: async () => state,
    recoverLostTask: async () => {
      if (!state) return false;
      state = {
        ...state,
        status: 'pending',
        endTime: undefined,
        error: undefined,
      };
      return true;
    },
    expireLostTask: async () => true,
  }),
  executeAgentTask: async (params: Record<string, unknown>) => {
    dispatched.push(params);
    return {
      agentId: params.taskId,
      content: '',
      state: 'running',
      summary: { durationMs: 0, tokensUsed: 0 },
    };
  },
};

const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreApiStub as never
);

afterAll(() => {
  spy.mockRestore();
});

const { handleRecoverAgentTask } =
  await import('../../src/infrastructure/http/handlers/agent2-handlers');

function makeRes(): { res: FakeRes; raw: Record<string, unknown> } {
  const raw: Record<string, unknown> = {
    headersSent: false,
    writeHead(code: number) {
      raw.statusCode = code;
      raw.headersSent = true;
      return raw;
    },
    end(body?: string) {
      raw.body = body ?? '';
      return raw;
    },
  };
  return { res: raw as unknown as FakeRes, raw };
}

function agentState(metadata: Record<string, unknown>) {
  return {
    id: 'recovered-task-1',
    type: 'local_agent',
    status: 'lost',
    description: '恢复任务',
    startTime: Date.now() - 1000,
    toolUseCount: 0,
    tokenCount: 0,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    metadata: { agentTask: true, ...metadata },
  };
}

describe('#2565 recover 重新入队', () => {
  test('有持久化 prompt ⇒ 以原 taskId 重新执行并返回 redispatched=true', async () => {
    dispatched.length = 0;
    state = agentState({
      prompt: '继续完成恢复任务',
      subagentType: 'researcher',
      model: 'm-1',
      priority: 'high',
    });
    const { raw } = makeRes();

    await handleRecoverAgentTask(
      {} as never,
      {} as never,
      raw as never,
      'recovered-task-1'
    );

    expect(raw.statusCode).toBe(200);
    const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      success: true,
      taskId: 'recovered-task-1',
      redispatched: true,
    });
    expect(dispatched).toHaveLength(1);
    const call = dispatched[0]!;
    expect(call.taskId).toBe('recovered-task-1');
    expect(call.prompt).toBe('继续完成恢复任务');
    expect(call.subagentType).toBe('researcher');
    expect(call.model).toBe('m-1');
    expect(call.priority).toBe('high');
    expect(call.runInBackground).toBe(true);
    expect(
      (call.metadata as Record<string, unknown>)['prompt']
    ).toBeUndefined();
  });

  test('旧记录缺 prompt ⇒ 不假称已重新执行，返回 redispatched=false + reason', async () => {
    dispatched.length = 0;
    state = agentState({});
    const { raw } = makeRes();

    await handleRecoverAgentTask(
      {} as never,
      {} as never,
      raw as never,
      'recovered-task-1'
    );

    expect(raw.statusCode).toBe(200);
    const body = JSON.parse(String(raw.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      success: true,
      taskId: 'recovered-task-1',
      redispatched: false,
    });
    expect(String(body.reason)).toContain('missing_prompt');
    expect(dispatched).toHaveLength(0);
  });
});
