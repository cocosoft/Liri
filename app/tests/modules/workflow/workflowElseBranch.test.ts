/**
 * #1620（else 分支切片）：when 不满足时执行 else 替代分支，输出回填原步骤 id。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowProvider,
  type WorkflowStepSpec,
} from '@openliri/workflow';
import { validateWorkflowTemplateSteps } from '@openliri/service/runtime/api/workflowTemplateValidation';
import { templateToDefinition } from '../../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate } from '../../../src/workspace/types';

function makeProvider(
  invoke: (
    step: WorkflowStepSpec,
    ctx: { outputs: Record<string, unknown>; vars?: Record<string, unknown> }
  ) => Promise<{ output?: unknown }>
): WorkflowProvider {
  return {
    providerId: 'test:else',
    listWorkflows: () => [],
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
    invokeStep: async (step, ctx) => invoke(step, ctx),
  };
}

function runEngine(definition: WorkflowDefinition, provider: WorkflowProvider) {
  const engine = new WorkflowEngine();
  engine.registerProvider({
    ...provider,
    providerId: 'test:else',
    listWorkflows: () => [definition],
  });
  return engine.execute(definition.name, {});
}

function branchDefinition(flag: boolean, withElse = true): WorkflowDefinition {
  return {
    name: 'else-branch',
    description: '',
    steps: [
      { id: 'seed', description: 'seed', tool: 'seed_tool' },
      {
        id: 'branch',
        description: 'branch',
        tool: 'then_tool',
        params: { side: 'then' },
        dependsOn: ['seed'],
        when: { ref: 'steps.seed.output.flag', op: 'equals', value: true },
        ...(withElse
          ? {
              else: {
                tool: 'else_tool',
                params: { side: 'else' },
              },
            }
          : {}),
      },
    ],
  } as WorkflowDefinition;
}

function branchProvider(flag: boolean, calls: Array<Record<string, unknown>>) {
  return makeProvider(async (step) => {
    calls.push({
      id: step.id,
      tool: step.tool,
      params: step.params,
    });
    if (step.id === 'seed') return { output: { flag } };
    if (step.tool === 'else_tool') return { output: { via: 'else' } };
    return { output: { via: 'then' } };
  });
}

describe('workflow else branch static validation', () => {
  it('rejects invalid else definitions', () => {
    const engine = new WorkflowEngine();
    const def = (extra: Record<string, unknown>): WorkflowDefinition =>
      ({
        name: 'else-bad',
        description: '',
        steps: [{ id: 'a', description: 'A', tool: 't', ...extra }],
      }) as WorkflowDefinition;

    expect(() => engine.validate(def({ else: {} }))).toThrow(/else\.tool/);
    expect(() =>
      engine.validate(
        def({
          else: { tool: 'x' },
          loop: {
            maxIterations: 2,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        })
      )
    ).toThrow(/else/);
    expect(() =>
      engine.validate(
        def({
          else: { tool: 'x' },
          forEach: { ref: 'steps.a.output.items' },
        })
      )
    ).toThrow(/else/);
  });

  it('accepts valid else definition', () => {
    const engine = new WorkflowEngine();
    expect(() =>
      engine.validate(
        branchDefinition(false, true)
      )
    ).not.toThrow();
  });
});

describe('WorkflowScheduler else branch', () => {
  it('when 不满足 + else ⇒ 执行 else 工具/参数，输出回填原步骤 id', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await runEngine(
      branchDefinition(false, true),
      branchProvider(false, calls)
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toEqual([
      { id: 'seed', tool: 'seed_tool', params: undefined },
      { id: 'branch', tool: 'else_tool', params: { side: 'else' } },
    ]);
    expect(result.value).toEqual({
      steps: ['seed', 'branch'],
      outputs: { seed: { flag: false }, branch: { via: 'else' } },
    });
  });

  it('when 满足 ⇒ 执行 then 分支，不执行 else', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await runEngine(
      branchDefinition(true, true),
      branchProvider(true, calls)
    );
    expect(result.stopReason).toBe('completed');
    expect(calls.map((c) => c.tool)).toEqual(['seed_tool', 'then_tool']);
    expect(result.value).toEqual({
      steps: ['seed', 'branch'],
      outputs: { seed: { flag: true }, branch: { via: 'then' } },
    });
  });

  it('when 不满足且无 else ⇒ 保持 skipped 语义', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await runEngine(
      branchDefinition(false, false),
      branchProvider(false, calls)
    );
    expect(result.stopReason).toBe('completed');
    expect(calls.map((c) => c.tool)).toEqual(['seed_tool']);
    expect(result.skippedSteps).toEqual(['branch']);
  });

  it('else 分支执行失败 ⇒ 步骤失败并带 else 工具归因', async () => {
    const definition = branchDefinition(false, true);
    const provider = makeProvider(async (step) => {
      if (step.id === 'seed') return { output: { flag: false } };
      throw new Error('else boom');
    });
    const result = await runEngine(definition, provider);
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['branch']);
    expect(result.error).toContain('else_tool');
    expect(result.error).toContain('else boom');
  });
});

describe('workflow template else validation/assembly', () => {
  const template: WorkflowTemplate = {
    id: 'else-template',
    name: 'Else Template',
    description: 'else',
    category: 'test',
    author: 'tester',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    steps: [
      {
        id: 'branch',
        name: 'Branch',
        description: 'branch',
        type: 'auto',
        tool: 'then_tool',
        params: { side: 'then' },
        when: { ref: 'steps.seed.output.flag', op: 'equals', value: true },
        else: { tool: 'else_tool', params: { side: 'else' } },
      },
    ],
  };

  it('模板校验接受合法 else，装配无损复制', () => {
    expect(validateWorkflowTemplateSteps(template.steps).ok).toBe(true);
    const definition = templateToDefinition(template);
    expect(definition?.steps[0]?.else).toEqual(template.steps[0]?.else);
  });

  it('模板校验拒绝非法 else / else+loop 组合', () => {
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'a',
          name: 'A',
          type: 'auto',
          tool: 'x',
          else: { params: {} },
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
          else: { tool: 'y' },
          loop: {
            maxIterations: 2,
            until: { ref: 'steps.a.output.ok', op: 'truthy' },
          },
        },
      ]).ok
    ).toBe(false);
  });
});
