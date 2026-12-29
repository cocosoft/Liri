/**
 * #1923：else 分支参数与步骤共享参数合并（分支参数覆盖同名键）。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowProvider,
  type WorkflowStepSpec,
} from '@openliri/workflow';

function makeProvider(calls: Array<Record<string, unknown>>): WorkflowProvider {
  return {
    providerId: 'test:else-params',
    listWorkflows: () => [definition],
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
    invokeStep: async (step: WorkflowStepSpec) => {
      calls.push({ id: step.id, tool: step.tool, params: step.params });
      if (step.id === 'seed') return { output: { flag: false } };
      return { output: { ok: true } };
    },
  };
}

const definition: WorkflowDefinition = {
  name: 'else-params-merge',
  description: '',
  steps: [
    { id: 'seed', description: 'seed', tool: 'seed_tool' },
    {
      id: 'branch',
      description: 'branch',
      tool: 'then_tool',
      params: { shared: 'step', keep: true },
      dependsOn: ['seed'],
      when: { ref: 'steps.seed.output.flag', op: 'equals', value: true },
      else: { tool: 'else_tool', params: { shared: 'else' } },
    },
  ],
} as WorkflowDefinition;

describe('#1923 else 分支参数合并', () => {
  it('分支声明部分参数 ⇒ 保留步骤共享参数并覆盖同名键', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const engine = new WorkflowEngine();
    const provider = makeProvider(calls);
    engine.registerProvider(provider);
    const result = await engine.execute(definition.name, {});
    expect(result.stopReason).toBe('completed');
    expect(calls[1]).toEqual({
      id: 'branch',
      tool: 'else_tool',
      params: { shared: 'else', keep: true },
    });
  });

  it('分支未声明 params ⇒ 回退步骤共享参数', async () => {
    const noBranchParams: WorkflowDefinition = {
      ...definition,
      steps: [
        definition.steps[0]!,
        {
          ...definition.steps[1]!,
          else: { tool: 'else_tool' },
        },
      ],
    } as WorkflowDefinition;
    const calls: Array<Record<string, unknown>> = [];
    const engine = new WorkflowEngine();
    engine.registerProvider({
      ...makeProvider(calls),
      listWorkflows: () => [noBranchParams],
    });
    const result = await engine.execute(noBranchParams.name, {});
    expect(result.stopReason).toBe('completed');
    expect(calls[1]?.params).toEqual({ shared: 'step', keep: true });
  });
});
