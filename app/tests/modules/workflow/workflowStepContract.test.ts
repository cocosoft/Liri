/**
 * #1620（Phase 2 切片）：工作流步骤输出契约（outputSchema）与程序化门（gate）。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  validateWorkflowOutputSchemaDefinition,
  validateWorkflowOutputValue,
  type WorkflowDefinition,
  type WorkflowOutputSchema,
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
    providerId: 'test:contract',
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
  const wrapped: WorkflowProvider = {
    ...provider,
    providerId: 'test:contract',
    listWorkflows: () => [definition],
  };
  engine.registerProvider(wrapped);
  return engine.execute(definition.name, {}, options);
}

function expectDefinitionValid(def: WorkflowDefinition): void {
  const engine = new WorkflowEngine();
  expect(() => engine.validate(def)).not.toThrow();
}

describe('workflow output contract validator', () => {
  const objectSchema: WorkflowOutputSchema = {
    type: 'object',
    required: ['count'],
    properties: {
      count: { type: 'integer', minimum: 1 },
      tags: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
        maxItems: 2,
      },
    },
    additionalProperties: false,
  };

  it('object required/properties/range/array items/additionalProperties', () => {
    expect(
      validateWorkflowOutputValue(objectSchema, {
        count: 2,
        tags: ['a'],
      })
    ).toBeNull();
    expect(validateWorkflowOutputValue(objectSchema, { count: 0 })).toContain(
      'output.count'
    );
    expect(
      validateWorkflowOutputValue(objectSchema, { count: 2, tags: [''] })
    ).toContain('output.tags[0]');
    expect(validateWorkflowOutputValue(objectSchema, {})).toContain(
      'required property "count"'
    );
    expect(
      validateWorkflowOutputValue(objectSchema, { count: 2, extra: true })
    ).toContain('unexpected property "extra"');
    expect(
      validateWorkflowOutputValue(objectSchema, {
        count: 2,
        tags: ['a', 'b', 'c'],
      })
    ).toContain('length <= 2');
  });

  it('enum/number/string/boolean/null/type-union', () => {
    expect(
      validateWorkflowOutputValue({ type: 'string', enum: ['a', 'b'] }, 'c')
    ).toContain('must be one of');
    expect(
      validateWorkflowOutputValue({ type: 'number', maximum: 3 }, 4)
    ).toContain('<= 3');
    expect(
      validateWorkflowOutputValue({ type: 'string', minLength: 2 }, 'a')
    ).toContain('length >= 2');
    expect(
      validateWorkflowOutputValue({ type: ['string', 'null'] }, null)
    ).toBeNull();
    expect(validateWorkflowOutputValue({ type: 'boolean' }, 1)).toContain(
      'expected boolean'
    );
  });

  it('schema definition validator accepts subset and rejects typo/unknown type', () => {
    expect(validateWorkflowOutputSchemaDefinition(objectSchema)).toEqual([]);
    expect(
      validateWorkflowOutputSchemaDefinition({ type: 'nope' }).join('\n')
    ).toContain('type');
    expect(
      validateWorkflowOutputSchemaDefinition({
        type: 'object',
        require: ['a'],
      }).join('\n')
    ).toContain('require');
  });
});

describe('workflow engine static validation', () => {
  it('rejects malformed outputSchema / gate', () => {
    const badSchemaDef: WorkflowDefinition = {
      name: 'bad-schema',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          outputSchema: { type: 'nope' } as unknown as WorkflowOutputSchema,
        },
      ],
    };
    const engine1 = new WorkflowEngine();
    expect(() => engine1.validate(badSchemaDef)).toThrow('outputSchema');

    const badGateDef: WorkflowDefinition = {
      name: 'bad-gate',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          gate: { ref: '', op: 'truthy' },
        },
      ],
    };
    const engine2 = new WorkflowEngine();
    expect(() => engine2.validate(badGateDef)).toThrow('gate');
  });

  it('accepts valid outputSchema / gate definitions', () => {
    expectDefinitionValid({
      name: 'valid-def',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          outputSchema: { type: 'object', required: ['ok'] },
          gate: { ref: 'steps.a.output.ok', op: 'truthy' },
        },
      ],
    });
  });
});

describe('WorkflowScheduler output contract & gate', () => {
  it('outputSchema 违规 ⇒ 步骤失败且错误包含契约错误码', async () => {
    const definition: WorkflowDefinition = {
      name: 'contract-fail',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          outputSchema: {
            type: 'object',
            required: ['count'],
            properties: { count: { type: 'integer', minimum: 1 } },
          },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => ({ output: { count: 0 } }))
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('WORKFLOW_OUTPUT_CONTRACT_INVALID');
    expect(result.error).toContain('output.count');
  });

  it('outputSchema 合规 ⇒ 完成并保留输出', async () => {
    const definition: WorkflowDefinition = {
      name: 'contract-ok',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          outputSchema: { type: 'string', minLength: 1 },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => ({ output: 'ok' }))
    );
    expect(result.stopReason).toBe('completed');
    expect(result.completedSteps).toEqual(['a']);
    expect(result.value).toEqual({ steps: ['a'], outputs: { a: 'ok' } });
  });

  it('outputSchema + retry：前一次违规可被重试修复', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'contract-retry',
      description: '',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          retry: { maxAttempts: 2, backoffMs: 1 },
          outputSchema: {
            type: 'object',
            required: ['count'],
            properties: { count: { type: 'integer', minimum: 1 } },
          },
        },
      ],
    };
    const attempts: Array<number | undefined> = [];
    const result = await runEngine(
      definition,
      makeProvider(async () => {
        calls++;
        return { output: calls === 1 ? { count: 'bad' } : { count: 2 } };
      }),
      { observer: { onStepEnd: (info) => attempts.push(info.attempts) } }
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toBe(2);
    expect(attempts).toEqual([2]);
  });

  it('gate 不满足 ⇒ 步骤失败（区别于 when 的 skipped）且不调用工具', async () => {
    const calls: string[] = [];
    const definition: WorkflowDefinition = {
      name: 'gate-fail',
      description: '',
      steps: [
        { id: 'gen', description: 'gen', tool: 't' },
        {
          id: 'use',
          description: 'use',
          tool: 't',
          dependsOn: ['gen'],
          gate: { ref: 'steps.gen.output.ok', op: 'equals', value: true },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async (step) => {
        calls.push(step.id);
        return { output: { ok: false } };
      })
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['use']);
    expect(result.error).toContain('门禁未通过');
    expect(calls).toEqual(['gen']);
  });

  it('gate 满足 ⇒ 正常执行下游步骤', async () => {
    const calls: string[] = [];
    const definition: WorkflowDefinition = {
      name: 'gate-pass',
      description: '',
      steps: [
        { id: 'gen', description: 'gen', tool: 't' },
        {
          id: 'use',
          description: 'use',
          tool: 't',
          dependsOn: ['gen'],
          gate: { ref: 'steps.gen.output.ok', op: 'equals', value: true },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async (step) => {
        calls.push(step.id);
        return { output: { ok: true } };
      })
    );
    expect(result.stopReason).toBe('completed');
    expect(calls).toEqual(['gen', 'use']);
  });

  it('gate 引用无法解析 ⇒ 步骤失败并给出解析错误', async () => {
    const definition: WorkflowDefinition = {
      name: 'gate-missing-ref',
      description: '',
      steps: [
        { id: 'gen', description: 'gen', tool: 't' },
        {
          id: 'use',
          description: 'use',
          tool: 't',
          dependsOn: ['gen'],
          gate: { ref: 'steps.gen.output.missing', op: 'exists' },
        },
      ],
    };
    const result = await runEngine(
      definition,
      makeProvider(async () => ({ output: { ok: true } }))
    );
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['use']);
    expect(result.error).toContain('门禁解析失败');
  });
});

describe('workflow template outputSchema / gate', () => {
  const template: WorkflowTemplate = {
    id: 'contract-template',
    name: 'Contract Template',
    description: 'contract',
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
        kind: 'tool',
        outputSchema: {
          type: 'object',
          required: ['content'],
          properties: { content: { type: 'string' } },
        },
        gate: { ref: 'steps.a.output.content', op: 'exists' },
      },
    ],
  };

  it('模板校验接受合法 outputSchema/gate，装配无损复制', () => {
    expect(validateWorkflowTemplateSteps(template.steps).ok).toBe(true);
    const definition = templateToDefinition(template);
    expect(definition?.steps[0]?.outputSchema).toEqual(
      template.steps[0]?.outputSchema
    );
    expect(definition?.steps[0]?.gate).toEqual(template.steps[0]?.gate);
  });

  it('模板校验拒绝非法 gate / outputSchema 类型', () => {
    expect(
      validateWorkflowTemplateSteps([
        {
          id: 'a',
          name: 'A',
          type: 'auto',
          tool: 'x',
          gate: { ref: '', op: 'bad' },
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
          outputSchema: [],
        },
      ]).ok
    ).toBe(false);
  });

  it('模板校验提前拒绝非法 outputSchema / else.outputSchema 定义', () => {
    const badType = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        type: 'auto',
        tool: 'x',
        outputSchema: { type: 'nope' },
      },
    ]);
    expect(badType.ok).toBe(false);
    expect(badType.errors.join('; ')).toContain('steps[0].outputSchema');
    expect(badType.errors.join('; ')).toContain('type');

    const typoField = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        type: 'auto',
        tool: 'x',
        outputSchema: { type: 'object', require: ['a'] },
      },
    ]);
    expect(typoField.ok).toBe(false);
    expect(typoField.errors.join('; ')).toContain('require');

    const badElse = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        type: 'auto',
        tool: 'x',
        when: { ref: 'steps.x.output.flag', op: 'truthy' },
        else: { tool: 'y', outputSchema: { type: 'nope' } },
      },
    ]);
    expect(badElse.ok).toBe(false);
    expect(badElse.errors.join('; ')).toContain('else.outputSchema');

    const validNested = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        type: 'auto',
        tool: 'x',
        outputSchema: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
          },
          additionalProperties: false,
        },
      },
    ]);
    expect(validNested).toEqual({ ok: true, errors: [] });
  });
});
