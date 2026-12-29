/** #1925：workflow:manage-template create/update 顶层字段类型校验。 */
import { describe, expect, it } from 'bun:test';
import {
  createWorkflowTemplateManageTool,
  type WorkflowTemplateManageDeps,
} from '../../src/workspace/workflowTemplateManageTool';
import type { WorkflowTemplate } from '../../src/workspace/types';
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';

function deps(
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

describe('#1925 manage-template 顶层字段校验', () => {
  it('create 非法字段类型 fail-loud；合法创建通过', async () => {
    const store = new Map<string, WorkflowTemplate>();
    const tool = createWorkflowTemplateManageTool(deps(store));
    const bad = await run(tool, {
      action: 'create',
      template: {
        name: 'x',
        steps: validSteps,
        tags: [1, 2],
        isPublic: 'yes',
      },
    });
    expect(bad.success).toBe(false);
    expect(store.size).toBe(0);
    const ok = await run(tool, {
      action: 'create',
      template: {
        name: 'ok',
        steps: validSteps,
        tags: ['a'],
        isPublic: true,
        description: 'd',
      },
    });
    expect(ok.success).toBe(true);
  });

  it('update 提供非法 name/isPublic 被拒绝，未提供字段保持原值', async () => {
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
      tags: [],
    };
    const store = new Map([[existing.id, existing]]);
    const tool = createWorkflowTemplateManageTool(deps(store));
    expect(
      (
        await run(tool, {
          action: 'update',
          id: 'user_1',
          template: { name: ' ' },
        })
      ).success
    ).toBe(false);
    expect(
      (
        await run(tool, {
          action: 'update',
          id: 'user_1',
          template: { isPublic: 'yes' },
        })
      ).success
    ).toBe(false);
    const ok = await run(tool, {
      action: 'update',
      id: 'user_1',
      template: { description: 'new' },
    });
    expect(ok.success).toBe(true);
    expect(store.get('user_1')?.name).toBe('old');
  });
});
