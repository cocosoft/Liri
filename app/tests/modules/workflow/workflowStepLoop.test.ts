/**
 * #1620（loop/until 切片）：有界步骤循环、反馈回灌、耗尽失败与模板同步。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowProvider,
  type WorkflowStepEndInfo,
  type WorkflowStepSpec,
} from '@openliri/workflow';
import { validateWorkflowTemplateSteps } from '@openliri/service/runtime/api/workflowTemplateValidation';
import { templateToDefinition } from '../../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate } from '../../../src/workspace/types';

function makeProvider(
  invoke: (
    step: WorkflowStepSpec,
    ctx: {
      outputs: Record<string, unknown>;
      vars?: Record<string, unknown>;
      signal?: AbortSignal;
    }
  ) => Promise<{ output?: unknown }>
): WorkflowProvider {
  return {
    providerId: 'test:loop',
    listWorkflows: () => [],
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
    invokeStep: async (step, ctx) => invoke(step, ctx),
  };
}

function runEngine(
  definition: WorkflowDefinition,
  provider: WorkflowProvider,
  options?: Parameters<WorkflowEngine['execute']>[2]
) {
  const engine = new WorkflowEngine();
  engine.registerProvider({
    ...provider,
    providerId: 'test:loop',
    listWorkflows: () => [definition],
  });
  return engine.execute(definition.name, {}, options);
}

describe('workflow loop static validation', () => {
  it('rejects invalid loop definitions', () => {
    const engine = new WorkflowEngine();
    const base = (loop: unknown, extra: Partial<WorkflowStepSpec> = {}) =>
      ({
        name: 'loop-bad',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 't',
            loop,
            ...extra,
          },
        ],
      }) as WorkflowDefinition;

    expect(() =>
      engine.validate(
        base({
          maxIterations: 0,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        })
      )
    ).toThrow(/maxIterations/);
    expect(() => engine.validate(base({ maxIterations: 2 }))).toThrow(/until/);
    expect(() =>
      engine.validate(
        base({
          maxIterations: 2,
          maxDurationMs: 0,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        })
      )
    ).toThrow(/maxDurationMs/);
    expect(() =>
      engine.validate(
        base({
          maxIterations: 2,
          maxTokens: 0,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        })
      )
    ).toThrow(/maxTokens/);
    expect(() =>
      engine.validate(
        base(
          {
            maxIterations: 2,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
          { forEach: { ref: 'steps.a.output.items' } }
        )
      )
    ).toThrow(/forEach/);
  });

  it('accepts valid loop definition', () => {
    const engine = new WorkflowEngine();
    expect(() =>
      engine.validate({
        name: 'loop-ok',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 't',
            loop: {
              maxIterations: 3,
              until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
            },
          },
        ],
      })
    ).not.toThrow();
  });
});

describe('WorkflowScheduler bounded loop', () => {
  it('until 在后续迭代满足 ⇒ 完成并输出最终结果，调用次数有界', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-pass',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 4,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => {
        calls++;
        return { output: { ok: calls >= 2, draft: calls } };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
    expect(result.value).toEqual({
      steps: ['a'],
      outputs: { a: { ok: true, draft: 2 } },
    });
  });

  it('第 2 次迭代能看到上一轮迭代输出（反馈回灌）', async () => {
    const seen: unknown[] = [];
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-feedback',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 3,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async (_step, ctx) => {
        calls++;
        seen.push((ctx.outputs as Record<string, unknown>).a);
        return {
          output:
            calls === 1 ? { ok: false, draft: 1 } : { ok: true, draft: 2 },
        };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(seen).toEqual([undefined, { ok: false, draft: 1 }]);
  });

  it('每轮迭代记录传递到 step_end observer（iteration/ok/attempts/duration/tokens）', async () => {
    let calls = 0;
    const seen: WorkflowStepEndInfo[] = [];
    const definition: WorkflowDefinition = {
      name: 'loop-iterations-observer',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 4,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const provider = {
      providerId: 'test:loop-iter',
      listWorkflows: () => [definition],
      execute: async () => ({
        stopReason: 'completed' as const,
        completedSteps: [],
      }),
      invokeStep: async () => {
        calls++;
        return {
          output: { ok: calls >= 2 },
          usage: { totalTokens: 5 },
        };
      },
    } as unknown as WorkflowProvider;
    const result = await runEngine(definition, provider, {
      observer: { onStepEnd: (info) => seen.push(info) },
    });
    expect(result.stopReason).toBe('completed');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.attempts).toBe(2);
    expect(seen[0]?.iterations).toHaveLength(2);
    expect(seen[0]?.iterations?.[0]).toMatchObject({
      iteration: 1,
      ok: true,
      attempts: 1,
      tokens: 5,
    });
    expect(seen[0]?.iterations?.[1]).toMatchObject({
      iteration: 2,
      ok: true,
      attempts: 1,
      tokens: 5,
    });
    expect(typeof seen[0]?.iterations?.[0]?.durationMs).toBe('number');
  });

  it('迭代失败也会记录 ok=false 与 error', async () => {
    const seen: WorkflowStepEndInfo[] = [];
    const definition: WorkflowDefinition = {
      name: 'loop-iteration-fail',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 3,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ],
    };
    const provider = makeProvider(async () => {
      throw new Error('iteration boom');
    });
    const result = await runEngine(definition, provider, {
      observer: { onStepEnd: (info) => seen.push(info) },
    });
    expect(result.stopReason).toBe('error');
    expect(seen[0]?.iterations).toHaveLength(1);
    expect(seen[0]?.iterations?.[0]).toMatchObject({
      iteration: 1,
      ok: false,
      attempts: 1,
      error: 'iteration boom',
    });
  });

  it('达到最大迭代仍未满足 ⇒ WORKFLOW_LOOP_EXHAUSTED 失败且无残留输出', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-exhausted',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 2,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => {
        calls++;
        return { output: { ok: false, draft: calls } };
      })
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('WORKFLOW_LOOP_EXHAUSTED');
    expect(calls).toBe(2);
    expect(result.value).toBeUndefined();
  });

  it('时间预算耗尽 ⇒ WORKFLOW_LOOP_BUDGET_EXHAUSTED（先于最大迭代归因）', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-budget',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 5,
            maxDurationMs: 1,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return { output: { ok: false } };
      })
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('WORKFLOW_LOOP_BUDGET_EXHAUSTED');
    expect(calls).toBe(1);
  });

  it('until 在预算内满足 ⇒ 正常完成（预算不误伤）', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-budget-ok',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 5,
            maxDurationMs: 10000,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => {
        calls++;
        return { output: { ok: calls >= 2 } };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
  });

  it('token 预算耗尽 ⇒ WORKFLOW_LOOP_BUDGET_EXHAUSTED（累计 usage 超限）', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-token-budget',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 10,
            maxTokens: 80,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const provider = {
      providerId: 'test:loop-token',
      listWorkflows: () => [definition],
      execute: async () => ({
        stopReason: 'completed' as const,
        completedSteps: [],
      }),
      invokeStep: async () => {
        calls++;
        return { output: { ok: false }, usage: { totalTokens: 50 } };
      },
    } as unknown as WorkflowProvider;
    const result = await runEngine(definition, provider);
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('WORKFLOW_LOOP_BUDGET_EXHAUSTED');
    expect(result.error).toContain('maxTokens=80');
    expect(calls).toBe(2);
  });

  it('token 用量也可由 inputTokens+outputTokens 汇总；until 满足优先于预算', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'loop-token-ok',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 5,
            maxTokens: 30,
            until: { ref: 'steps.a.output.ok', op: 'equals', value: true },
          },
        },
      ],
    };
    const provider = {
      providerId: 'test:loop-token',
      listWorkflows: () => [definition],
      execute: async () => ({
        stopReason: 'completed' as const,
        completedSteps: [],
      }),
      invokeStep: async () => {
        calls++;
        return {
          output: { ok: calls >= 2 },
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      },
    } as unknown as WorkflowProvider;
    const result = await runEngine(definition, provider);
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
  });

  it('until 引用解析失败 ⇒ 步骤失败并给出循环条件解析错误', async () => {
    const definition: WorkflowDefinition = {
      name: 'loop-bad-ref',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          loop: {
            maxIterations: 2,
            until: { ref: 'steps.a.output.missing', op: 'exists' },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => ({ output: { ok: true } }))
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('循环条件解析失败');
  });
});

describe('workflow template loop validation/assembly', () => {
  const template: WorkflowTemplate = {
    id: 'loop-template',
    name: 'Loop Template',
    description: 'loop',
    category: 'test',
    author: 'tester',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    steps: [
      {
        id: 'a',
        name: 'A',
        description: 'A',
        type: 'auto',
        tool: 'file_read',
        loop: {
          maxIterations: 3,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        },
      },
    ],
  };

  it('模板校验接受合法 loop，装配无损复制', () => {
    expect(validateWorkflowTemplateSteps(template.steps).ok).toBe(true);
    const definition = templateToDefinition(template);
    expect(definition?.steps[0]?.loop).toEqual(template.steps[0]?.loop);
    const withBudget = validateWorkflowTemplateSteps([
      {
        ...template.steps[0],
        loop: {
          maxIterations: 3,
          maxDurationMs: 5000,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        },
      },
    ]);
    expect(withBudget.ok).toBe(true);
    expect(
      validateWorkflowTemplateSteps([
        {
          ...template.steps[0],
          loop: {
            maxIterations: 3,
            maxDurationMs: 0,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ]).ok
    ).toBe(false);
    expect(
      validateWorkflowTemplateSteps([
        {
          ...template.steps[0],
          loop: {
            maxIterations: 3,
            maxTokens: 100,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ]).ok
    ).toBe(true);
    expect(
      validateWorkflowTemplateSteps([
        {
          ...template.steps[0],
          loop: {
            maxIterations: 3,
            maxTokens: 0,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ]).ok
    ).toBe(false);
  });

  it('模板校验拒绝非法 loop / loop+forEach 组合', () => {
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'a',
          name: 'A',
          type: 'auto',
          tool: 'x',
          loop: {
            maxIterations: 0,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ]).ok
    ).toBe(false);
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'a',
          name: 'A',
          type: 'auto',
          tool: 'x',
          loop: {
            maxIterations: 2,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
          forEach: { ref: 'steps.a.output.items' },
        },
      ]).ok
    ).toBe(false);
  });
});
