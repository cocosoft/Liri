/**
 * #1620（fan-out 聚合切片）：all / any / threshold 聚合语义与模板同步。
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
    ctx: {
      outputs: Record<string, unknown>;
      vars?: Record<string, unknown>;
      signal?: AbortSignal;
    }
  ) => Promise<{ output?: unknown }>
): WorkflowProvider {
  return {
    providerId: 'test:aggregate',
    listWorkflows: () => [],
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
    invokeStep: async (step, ctx) => invoke(step, ctx),
  };
}

function runEngine(definition: WorkflowDefinition, provider: WorkflowProvider) {
  const engine = new WorkflowEngine();
  engine.registerProvider({
    ...provider,
    providerId: 'test:aggregate',
    listWorkflows: () => [definition],
  });
  return engine.execute(definition.name, {});
}

function fanoutDefinition(
  items: unknown[],
  aggregate: unknown
): WorkflowDefinition {
  return {
    name: 'aggregate',
    description: '',
    steps: [
      { id: 'list', description: 'list', tool: 't' },
      {
        id: 'map',
        description: 'map',
        tool: 't',
        dependsOn: ['list'],
        forEach: {
          ref: 'steps.list.output.items',
          concurrency: 2,
          aggregate,
        },
      },
    ],
  } as WorkflowDefinition;
}

function fanoutProvider(
  items: unknown[],
  isFailure: (item: unknown) => boolean
): WorkflowProvider {
  return makeProvider(async (step, ctx) => {
    if (step.id === 'list') return { output: { items } };
    const item = ctx.vars?.item;
    if (isFailure(item)) throw new Error(`item failed: ${String(item)}`);
    return { output: { value: item } };
  });
}

describe('workflow forEach aggregate static validation', () => {
  it('rejects invalid aggregate definitions and accepts valid ones', () => {
    const engine = new WorkflowEngine();
    const def = (aggregate: unknown): WorkflowDefinition =>
      ({
        name: 'agg-bad',
        description: '',
        steps: [
          {
            id: 'map',
            description: 'map',
            tool: 't',
            forEach: { ref: 'steps.list.output.items', aggregate },
          },
        ],
      }) as WorkflowDefinition;

    expect(() => engine.validate(def({ mode: 'bogus' }))).toThrow(/aggregate/);
    expect(() =>
      engine.validate(def({ mode: 'threshold', threshold: 0 }))
    ).toThrow(/threshold/);
    expect(() => engine.validate(def({ mode: 'all' }))).not.toThrow();
    expect(() => engine.validate(def({ mode: 'any' }))).not.toThrow();
    expect(() =>
      engine.validate(def({ mode: 'threshold', threshold: 2 }))
    ).not.toThrow();
  });
});

describe('WorkflowScheduler forEach aggregate', () => {
  it('any：部分失败仍完成，失败项以 null 占位保持索引对齐', async () => {
    const result = await runEngine(
      fanoutDefinition([1, 2, 3], { mode: 'any' }),
      fanoutProvider([1, 2, 3], (item) => item === 1 || item === 3)
    );
    expect(result.stopReason).toBe('completed');
    expect(result.failedSteps).toBeUndefined();
    expect(result.value).toEqual({
      steps: ['list', 'map'],
      outputs: {
        list: { items: [1, 2, 3] },
        map: [null, { value: 2 }, null],
      },
    });
  });

  it('any：全部失败 ⇒ 扇出聚合失败', async () => {
    const result = await runEngine(
      fanoutDefinition([1, 2], { mode: 'any' }),
      fanoutProvider([1, 2], () => true)
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['map']);
    expect(result.error).toContain('扇出聚合失败');
    expect(result.error).toContain('any');
  });

  it('threshold：成功数达到阈值 ⇒ 完成；未达到 ⇒ 失败', async () => {
    const items = [1, 2, 3];
    const ok = await runEngine(
      fanoutDefinition(items, { mode: 'threshold', threshold: 2 }),
      fanoutProvider(items, (item) => item === 2)
    );
    expect(ok.stopReason).toBe('completed');
    expect(ok.value).toEqual({
      steps: ['list', 'map'],
      outputs: {
        list: { items: [1, 2, 3] },
        map: [{ value: 1 }, null, { value: 3 }],
      },
    });

    const failed = await runEngine(
      fanoutDefinition(items, { mode: 'threshold', threshold: 3 }),
      fanoutProvider(items, (item) => item === 2)
    );
    expect(failed.stopReason).toBe('error');
    expect(failed.failedSteps).toEqual(['map']);
    expect(failed.error).toContain('扇出聚合失败');
    expect(failed.error).toContain('threshold');
  });

  it('默认 all：任一失败 ⇒ 失败（行为不变）', async () => {
    const result = await runEngine(
      fanoutDefinition([1, 2], undefined),
      fanoutProvider([1, 2], (item) => item === 1)
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['map']);
    expect(result.error).toContain('扇出失败');
  });

  it('空数组：默认 all 完成空数组；any 失败', async () => {
    const all = await runEngine(
      fanoutDefinition([], undefined),
      fanoutProvider([], () => false)
    );
    expect(all.stopReason).toBe('completed');
    expect(all.value).toEqual({
      steps: ['list', 'map'],
      outputs: { list: { items: [] }, map: [] },
    });

    const any = await runEngine(
      fanoutDefinition([], { mode: 'any' }),
      fanoutProvider([], () => false)
    );
    expect(any.stopReason).toBe('error');
    expect(any.failedSteps).toEqual(['map']);
    expect(any.error).toContain('扇出聚合失败');
  });
});

describe('workflow template forEach.aggregate', () => {
  const template: WorkflowTemplate = {
    id: 'agg-template',
    name: 'Agg Template',
    description: 'agg',
    category: 'test',
    author: 'tester',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
    steps: [
      {
        id: 'map',
        name: 'Map',
        description: 'map',
        type: 'auto',
        tool: 'file_read',
        forEach: {
          ref: 'steps.list.output.items',
          aggregate: { mode: 'threshold', threshold: 2 },
        },
      },
    ],
  };

  it('模板校验接受合法 aggregate，装配无损复制', () => {
    expect(validateWorkflowTemplateSteps(template.steps).ok).toBe(true);
    const definition = templateToDefinition(template);
    expect(definition?.steps[0]?.forEach).toEqual(template.steps[0]?.forEach);
  });

  it('模板校验拒绝非法 aggregate', () => {
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'map',
          name: 'Map',
          type: 'auto',
          tool: 'x',
          forEach: {
            ref: 'steps.list.output.items',
            aggregate: { mode: 'bogus' },
          },
        },
      ]).ok
    ).toBe(false);
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'map',
          name: 'Map',
          type: 'auto',
          tool: 'x',
          forEach: {
            ref: 'steps.list.output.items',
            aggregate: { mode: 'threshold', threshold: 0 },
          },
        },
      ]).ok
    ).toBe(false);
  });
});
