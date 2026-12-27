// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #699：OrchEngine 必须把前驱子任务结果注入下游上下文，
 * 并落实 dependsOnMode 的 hard（跳过）/ soft（DEPENDENCY_DEGRADED）语义。
 */
import { describe, expect, it } from 'bun:test';
import { OrchEngine } from '../../src/ai/router/OrchEngine.js';
import type {
  TaskDecomposer,
  SubTask,
} from '../../src/ai/router/TaskDecomposer.js';
import type { RouteDecision } from '../../src/ai/router/types.js';

const decision: RouteDecision = {
  provider: 'p',
  model: 'm',
  tier: 'medium',
  reason: 'test',
};

function makeTask(
  id: string,
  description: string,
  extra: Partial<SubTask> = {}
): SubTask {
  return {
    id,
    description,
    dependsOn: [],
    status: 'pending',
    ...extra,
  };
}

function makeEngine(
  subTasks: SubTask[],
  executeFn: (decision: RouteDecision, message: string) => Promise<string>
): OrchEngine {
  const decomposer = {
    decompose: async () => ({
      mainTier: 'medium' as const,
      reasoning: 'test',
      subTasks,
    }),
  } as unknown as TaskDecomposer;
  return new OrchEngine(decomposer, async () => decision, executeFn);
}

describe('OrchEngine 依赖语义（Issue #699）', () => {
  it('成功前驱的响应结果注入依赖子任务的上下文', async () => {
    const messages: string[] = [];
    const engine = makeEngine(
      [
        makeTask('step-1', 'first'),
        makeTask('step-2', 'second', { dependsOn: ['step-1'] }),
      ],
      async (_decision, message) => {
        messages.push(message);
        return message.includes('first') ? 'STEP1_OUTPUT' : 'STEP2_OUTPUT';
      }
    );

    const result = await engine.orchestrate('原始请求');
    expect(result.allSucceeded).toBe(true);
    const step2Message = messages.find((m) => m.includes('second'));
    expect(step2Message).toBeDefined();
    expect(step2Message).toContain('STEP1_OUTPUT');
  });

  it('hard 依赖前驱失败时后继被跳过，不调用执行函数', async () => {
    let secondExecuted = false;
    const engine = makeEngine(
      [
        makeTask('step-1', 'fail-first'),
        makeTask('step-2', 'second', { dependsOn: ['step-1'] }),
      ],
      async (_decision, message) => {
        if (message.includes('fail-first')) {
          throw new Error('boom');
        }
        secondExecuted = true;
        return 'ok';
      }
    );

    const result = await engine.orchestrate('原始请求');
    expect(secondExecuted).toBe(false);
    const second = result.subTaskResults.find((r) => r.subTaskId === 'step-2');
    expect(second?.success).toBe(false);
    expect(`${second?.error ?? ''} ${second?.decision.reason ?? ''}`).toContain(
      'step-1'
    );
  });

  it('soft 依赖前驱失败时后继继续执行并带有 DEGRADED 标注', async () => {
    let secondMessage = '';
    const engine = makeEngine(
      [
        makeTask('step-1', 'fail-first'),
        makeTask('step-2', 'second', {
          dependsOn: ['step-1'],
          dependsOnMode: 'soft',
        }),
      ],
      async (_decision, message) => {
        if (message.includes('fail-first')) {
          throw new Error('boom');
        }
        secondMessage = message;
        return 'SOFT_OK';
      }
    );

    const result = await engine.orchestrate('原始请求');
    const second = result.subTaskResults.find((r) => r.subTaskId === 'step-2');
    expect(second?.success).toBe(true);
    expect(second?.response).toBe('SOFT_OK');
    expect(secondMessage).toContain('[DEPENDENCY_DEGRADED]');
  });
});
