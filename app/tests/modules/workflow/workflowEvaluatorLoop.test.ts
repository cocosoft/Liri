/**
 * #1620（evaluator-optimizer 切片）：统一 evaluator seam 接入有界循环/评估门，
 * 确定性 fake evaluator 覆盖首轮通过/多轮反馈/达上限/预算耗尽/评估器异常 fail-closed/取消。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  normalizeWorkflowEvaluationResult,
  type WorkflowDefinition,
  type WorkflowEvaluator,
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
      feedback?: string;
      iteration?: number;
      signal?: AbortSignal;
    }
  ) => Promise<{ output?: unknown; usage?: { totalTokens?: number } }>
): WorkflowProvider {
  return {
    providerId: 'test:evaluator-loop',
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
    providerId: 'test:evaluator-loop',
    listWorkflows: () => [definition],
  });
  return engine.execute(definition.name, {}, options);
}

const loopDefinition = (
  loop: Partial<NonNullable<WorkflowStepSpec['loop']>>
): WorkflowDefinition => ({
  name: 'evaluator-loop',
  description: '',
  steps: [
    {
      id: 'draft',
      description: '生成并修订',
      tool: 'generate',
      loop: {
        criteria: ['输出包含完成标记'],
        ...loop,
        maxIterations: loop.maxIterations ?? 3,
      },
    },
  ],
});

describe('workflow evaluator-optimizer loop', () => {
  it('首轮评估通过 ⇒ completed，迭代记录含 criteria/verdict/feedback/stopReason', async () => {
    const seen: WorkflowStepEndInfo[] = [];
    let calls = 0;
    const result = await runEngine(
      loopDefinition({}),
      makeProvider(async () => {
        calls++;
        return { output: { text: 'DONE' } };
      }),
      {
        evaluator: async () => ({
          verdict: 'APPROVE',
          confidence: 0.95,
          feedback: '满足验收标准',
          checks: [{ item: '输出包含完成标记', passed: true }],
        }),
        observer: { onStepEnd: (info) => seen.push(info) },
      }
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.stopReason).toBe('passed');
    expect(seen[0]?.iterations).toHaveLength(1);
    expect(seen[0]?.iterations?.[0]).toMatchObject({
      iteration: 1,
      ok: true,
      passed: true,
      verdict: 'APPROVE',
      decision: 'approve',
      confidence: 0.95,
      feedback: '满足验收标准',
      criteria: ['输出包含完成标记'],
      checks: [{ item: '输出包含完成标记', passed: true }],
      stopReason: 'passed',
    });
  });

  it('多轮评估后通过：反馈回灌下一轮，每轮可见', async () => {
    const feedbackSeen: Array<string | undefined> = [];
    const evaluatorInputs: Array<{ iteration: number; feedback?: string }> = [];
    let calls = 0;
    const evaluator: WorkflowEvaluator = async (input) => {
      evaluatorInputs.push({
        iteration: input.iteration,
        ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
      });
      return input.iteration === 1
        ? { passed: false, verdict: 'REJECT', feedback: '补齐缺失字段' }
        : { passed: true, verdict: 'APPROVE', feedback: '已补齐' };
    };
    const result = await runEngine(
      loopDefinition({}),
      makeProvider(async (_step, ctx) => {
        calls++;
        feedbackSeen.push(ctx.feedback);
        return { output: { fields: calls === 1 ? [] : ['a'] } };
      }),
      { evaluator }
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
    expect(feedbackSeen).toEqual([undefined, '补齐缺失字段']);
    expect(evaluatorInputs).toEqual([
      { iteration: 1 },
      { iteration: 2, feedback: '补齐缺失字段' },
    ]);
    expect(result.value).toEqual({
      steps: ['draft'],
      outputs: { draft: { fields: ['a'] } },
    });
  });

  it('评估器持续拒绝 ⇒ 达上限 max_iterations 且停止在 maxIterations 次', async () => {
    let calls = 0;
    const seen: WorkflowStepEndInfo[] = [];
    const result = await runEngine(
      loopDefinition({ maxIterations: 2 }),
      makeProvider(async () => {
        calls++;
        return { output: { ok: false } };
      }),
      {
        evaluator: async () => ({ passed: false, feedback: '继续改' }),
        observer: { onStepEnd: (info) => seen.push(info) },
      }
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['draft']);
    expect(result.error).toContain('WORKFLOW_LOOP_EXHAUSTED');
    expect(calls).toBe(2);
    expect(seen[0]?.iterations).toHaveLength(2);
    expect(seen[0]?.iterations?.[1]?.stopReason).toBe('max_iterations');
    expect(seen[0]?.stopReason).toBe('max_iterations');
  });

  it('评估器拒绝且 token 预算耗尽 ⇒ budget_exhausted', async () => {
    let calls = 0;
    const seen: WorkflowStepEndInfo[] = [];
    const result = await runEngine(
      loopDefinition({ maxIterations: 5, maxTokens: 50 }),
      makeProvider(async () => {
        calls++;
        return { output: { draft: calls }, usage: { totalTokens: 30 } };
      }),
      {
        evaluator: async () => ({ passed: false, feedback: '继续' }),
        observer: { onStepEnd: (info) => seen.push(info) },
      }
    );
    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('WORKFLOW_LOOP_BUDGET_EXHAUSTED');
    expect(calls).toBe(2);
    expect(seen[0]?.iterations?.[1]?.stopReason).toBe('budget_exhausted');
    expect(seen[0]?.stopReason).toBe('budget_exhausted');
  });

  it('评估器抛异常 ⇒ fail-closed（步骤失败，不通过）', async () => {
    let calls = 0;
    const result = await runEngine(
      loopDefinition({}),
      makeProvider(async () => {
        calls++;
        return { output: { text: 'DONE' } };
      }),
      {
        evaluator: async () => {
          throw new Error('evaluator boom');
        },
      }
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['draft']);
    expect(result.error).toContain('WORKFLOW_EVALUATOR_ERROR');
    expect(result.error).toContain('evaluator boom');
    expect(calls).toBe(1);
    expect(result.value).toBeUndefined();
  });

  it('评估器返回无法识别的结论 ⇒ fail-closed', async () => {
    const result = await runEngine(
      loopDefinition({}),
      makeProvider(async () => ({ output: 'anything' })),
      {
        evaluator: async () => ({ nonsense: true }),
      }
    );
    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('WORKFLOW_EVALUATOR_ERROR');
  });

  it('评估器挂起 ⇒ 受 step.timeoutMs 约束超时 fail-closed（#2494）', async () => {
    const definition = loopDefinition({});
    definition.steps[0]!.timeoutMs = 20;
    const result = await runEngine(
      definition,
      makeProvider(async () => ({ output: { text: 'DONE' } })),
      {
        evaluator: () => new Promise<never>(() => {}),
      }
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['draft']);
    expect(result.error).toContain('超时');
  });

  it('取消：评估期间中止 ⇒ cancelled，迭代记录 stopReason=cancelled', async () => {
    const controller = new AbortController();
    const seen: WorkflowStepEndInfo[] = [];
    const result = await runEngine(
      loopDefinition({ maxIterations: 3 }),
      makeProvider(async () => ({ output: { text: 'DONE' } })),
      {
        signal: controller.signal,
        evaluator: async () => {
          controller.abort();
          return { passed: false, feedback: '继续' };
        },
        observer: { onStepEnd: (info) => seen.push(info) },
      }
    );
    expect(result.stopReason).toBe('cancelled');
    expect(seen[0]?.outcome).toBe('cancelled');
    expect(seen[0]?.iterations?.[0]?.stopReason).toBe('cancelled');
    expect(seen[0]?.stopReason).toBe('cancelled');
  });

  it('评估器作为工具步骤调用（loop.evaluator.tool）并可携带 usage', async () => {
    const calls: string[] = [];
    const result = await runEngine(
      loopDefinition({ evaluator: { tool: 'judge' }, maxIterations: 2 }),
      makeProvider(async (step, ctx) => {
        calls.push(step.tool);
        if (step.tool === 'judge') {
          const iteration = Number(ctx.iteration ?? 1);
          return {
            output: {
              pass: iteration >= 2,
              feedback: iteration >= 2 ? 'ok' : '需要修订',
            },
            usage: { totalTokens: 5 },
          };
        }
        return { output: { draft: ctx.outputs.draft } };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toEqual(['generate', 'judge', 'generate', 'judge']);
  });

  it('Provider evaluateStep 也可作为评估器实现（无需注入 options.evaluator）', async () => {
    const seen: Array<{
      iteration: number;
      output: unknown;
      feedback?: string;
    }> = [];
    let genCalls = 0;
    const provider: WorkflowProvider = {
      providerId: 'test:evaluator-loop',
      listWorkflows: () => [loopDefinition({ maxIterations: 4 })],
      execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
      invokeStep: async () => {
        genCalls++;
        return { output: { text: `v${genCalls}` } };
      },
      evaluateStep: async (input) => {
        seen.push({
          iteration: input.iteration,
          output: input.output,
          ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
        });
        return input.iteration === 1
          ? { passed: false, feedback: '再改一版' }
          : { passed: true, feedback: '通过' };
      },
    };
    const result = await runEngine(
      loopDefinition({ maxIterations: 4 }),
      provider
    );
    expect(result.stopReason).toBe('completed');
    expect(genCalls).toBe(2);
    expect(seen).toEqual([
      { iteration: 1, output: { text: 'v1' } },
      { iteration: 2, output: { text: 'v2' }, feedback: '再改一版' },
    ]);
  });

  it('仅声明 criteria 且无任何评估器实现 ⇒ fail-closed 而非静默通过', async () => {
    let calls = 0;
    const result = await runEngine(
      loopDefinition({ maxIterations: 2 }),
      makeProvider(async () => {
        calls++;
        return { output: { text: 'DONE' } };
      })
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['draft']);
    expect(result.error).toContain('WORKFLOW_EVALUATOR_ERROR');
    expect(calls).toBe(1);
  });

  it('loop.until 可引用循环变量 iteration', async () => {
    let calls = 0;
    const result = await runEngine(
      {
        name: 'until-iteration',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 't',
            loop: {
              maxIterations: 3,
              until: { ref: 'iteration', op: 'equals', value: 2 },
            },
          },
        ],
      },
      makeProvider(async () => {
        calls++;
        return { output: { n: calls } };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
    expect(result.value).toEqual({ steps: ['a'], outputs: { a: { n: 2 } } });
  });

  it('loop.until 可引用反馈变量 feedback（首轮缺失视为不满足）', async () => {
    let calls = 0;
    const feedbackSeen: Array<string | undefined> = [];
    const result = await runEngine(
      {
        name: 'until-feedback',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 't',
            loop: {
              maxIterations: 3,
              until: { ref: 'feedback', op: 'equals', value: 'fix' },
            },
          },
        ],
      },
      makeProvider(async (_step, ctx) => {
        calls++;
        feedbackSeen.push(ctx.feedback);
        return { output: { n: calls } };
      }),
      {
        evaluator: async (input) =>
          input.iteration === 1
            ? { passed: false, feedback: 'fix' }
            : { passed: true, feedback: 'ok' },
      }
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
    expect(feedbackSeen).toEqual([undefined, 'fix']);
  });

  it('step.evaluate 门：失败 ⇒ 步骤失败；通过 ⇒ 保留输出', async () => {
    const def = (tool: string): WorkflowDefinition => ({
      name: `evaluate-gate-${tool}`,
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 'generate',
          evaluate: { criteria: '非空' },
        },
      ],
    });
    const rejected = await runEngine(
      def('reject'),
      makeProvider(async () => ({ output: 'bad' })),
      { evaluator: async () => ({ passed: false, feedback: '不合格' }) }
    );
    expect(rejected.stopReason).toBe('error');
    expect(rejected.failedSteps).toEqual(['a']);
    expect(rejected.error).toContain('WORKFLOW_EVALUATOR_REJECTED');
    expect(rejected.value).toBeUndefined();

    const passed = await runEngine(
      def('pass'),
      makeProvider(async () => ({ output: 'good' })),
      { evaluator: async () => ({ passed: true }) }
    );
    expect(passed.stopReason).toBe('completed');
    expect(passed.value).toEqual({ steps: ['a'], outputs: { a: 'good' } });
  });
});

describe('workflow evaluator normalization', () => {
  it('兼容 VerifierAgent / AgentSwarm / AlwaysOn verdict 并 fail-closed', () => {
    expect(
      normalizeWorkflowEvaluationResult({
        verdict: 'APPROVE',
        confidence: 0.9,
        feedback: 'ok',
      })
    ).toMatchObject({
      passed: true,
      decision: 'approve',
      verdict: 'APPROVE',
      confidence: 0.9,
    });
    expect(
      normalizeWorkflowEvaluationResult({ pass: false, feedback: 'bad' })
    ).toMatchObject({
      passed: false,
      decision: 'reject',
      feedback: 'bad',
    });
    expect(
      normalizeWorkflowEvaluationResult({ achieved: 'yes' })
    ).toMatchObject({ passed: true, decision: 'approve' });
    expect(normalizeWorkflowEvaluationResult({ foo: 'bar' })).toMatchObject({
      passed: false,
      decision: 'unknown',
    });
    expect(normalizeWorkflowEvaluationResult('not json')).toMatchObject({
      passed: false,
      decision: 'unknown',
    });
  });
});

describe('workflow template evaluator config', () => {
  const template: WorkflowTemplate = {
    id: 'eval-template',
    name: 'Eval Template',
    description: 'evaluator loop',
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
        tool: 'generate',
        loop: {
          maxIterations: 3,
          criteria: ['tests pass'],
          evaluator: { tool: 'judge', criteria: 'all green' },
        },
        evaluate: { tool: 'judge' },
      },
    ],
  };

  it('模板校验接受 evaluator/criteria/evaluate 并装配无损复制', () => {
    expect(validateWorkflowTemplateSteps(template.steps).ok).toBe(true);
    const definition = templateToDefinition(template);
    expect(definition?.steps[0]?.loop?.criteria).toEqual(['tests pass']);
    expect(definition?.steps[0]?.loop?.evaluator).toEqual({
      tool: 'judge',
      criteria: 'all green',
    });
    expect(definition?.steps[0]?.evaluate).toEqual({ tool: 'judge' });
    const engine = new WorkflowEngine();
    expect(() => engine.validate(definition!)).not.toThrow();
  });

  it('模板/引擎校验拒绝非法 evaluator 与空 criteria', () => {
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'a',
          name: 'A',
          type: 'auto',
          tool: 'x',
          loop: {
            maxIterations: 2,
            criteria: [],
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
          evaluate: { tool: '' },
        },
      ]).ok
    ).toBe(false);
    const engine = new WorkflowEngine();
    expect(() =>
      engine.validate({
        name: 'bad-eval',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 'x',
            loop: { maxIterations: 2, evaluator: { tool: '' } },
          } as WorkflowStepSpec,
        ],
      })
    ).toThrow(/evaluator/);
  });

  it('未消费的 failClosed 字段被模板与引擎校验一致拒绝', () => {
    const templateResult = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        type: 'auto',
        tool: 'x',
        evaluate: { tool: 'judge', failClosed: false },
      },
    ]);
    expect(templateResult.ok).toBe(false);
    expect(templateResult.errors.join('; ')).toContain('failClosed');

    const engine = new WorkflowEngine();
    expect(() =>
      engine.validate({
        name: 'bad-failclosed',
        description: '',
        steps: [
          {
            id: 'a',
            description: 'A',
            tool: 'x',
            evaluate: { tool: 'judge', failClosed: false },
          } as WorkflowStepSpec,
        ],
      })
    ).toThrow(/failClosed/);
  });
});
