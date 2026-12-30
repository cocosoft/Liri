/**
 * manage-template validate 顶层字段与 expectedUpdatedAt 类型守卫回归
 * （issue #2495 / #2478）。
 */
import { describe, expect, it } from 'bun:test';
import {
  createWorkflowTemplateManageTool,
  type WorkflowTemplateManageDeps,
} from '../../src/workspace/workflowTemplateManageTool';
import type { WorkflowTemplate } from '../../src/workspace/types';
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';

function makeDeps(
  store: Map<string, WorkflowTemplate>
): WorkflowTemplateManageDeps {
  return {
    list: async () => [...store.values()],
    get: async (id) => store.get(id) ?? null,
    upsert: async (t) => {
      store.set(t.id, t);
      return t;
    },
    updateIfUnchanged: async (t, expected) => {
      const existing = store.get(t.id);
      if (!existing || existing.updatedAt !== expected) return false;
      store.set(t.id, t);
      return true;
    },
    remove: async (id) => store.delete(id),
  };
}

async function run(tool: Tool, input: Record<string, unknown>) {
  return tool.execute(input, {} as ToolUseContext);
}

const validSteps = [{ id: 'a', name: 'A', type: 'auto', tool: 'grep' }];

describe('manage-template validate/CAS（issue #2495 / #2478）', () => {
  it('validate 校验顶层字段类型，合法模板仍 valid', async () => {
    const store = new Map<string, WorkflowTemplate>();
    const tool = createWorkflowTemplateManageTool(makeDeps(store));
    const bad = await run(tool, {
      action: 'validate',
      template: {
        name: 123,
        description: 42,
        tags: 'x',
        isPublic: 'yes',
        steps: validSteps,
      },
    });
    expect(bad.success).toBe(true);
    const badData = bad.data as { valid: boolean; errors: string[] };
    expect(badData.valid).toBe(false);
    expect(badData.errors.some((e) => e.includes('name'))).toBe(true);
    expect(badData.errors.some((e) => e.includes('tags'))).toBe(true);

    const ok = await run(tool, {
      action: 'validate',
      template: {
        name: 'ok',
        description: 'd',
        tags: ['a'],
        isPublic: true,
        steps: validSteps,
      },
    });
    expect((ok.data as { valid: boolean }).valid).toBe(true);
  });

  it('update expectedUpdatedAt 非字符串 fail-loud 且不落库', async () => {
    const existing: WorkflowTemplate = {
      id: 'user_1',
      name: 'old',
      description: '',
      category: 'custom',
      steps: validSteps as WorkflowTemplate['steps'],
      author: 'user',
      isPublic: false,
      usageCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const store = new Map([[existing.id, existing]]);
    const tool = createWorkflowTemplateManageTool(makeDeps(store));
    for (const bad of [123, true, {}, []]) {
      const res = await run(tool, {
        action: 'update',
        id: 'user_1',
        template: { description: 'changed' },
        expectedUpdatedAt: bad,
      });
      expect(res.success).toBe(false);
      expect(store.get('user_1')?.description).toBe('');
    }

    const ok = await run(tool, {
      action: 'update',
      id: 'user_1',
      template: { description: 'changed' },
      expectedUpdatedAt: existing.updatedAt,
    });
    expect(ok.success).toBe(true);
    expect(store.get('user_1')?.description).toBe('changed');
  });
});
