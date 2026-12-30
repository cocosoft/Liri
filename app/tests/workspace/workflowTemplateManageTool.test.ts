/**
 * `workflow:manage-template` 工具单测（Phase 1 Task 1-4）：CRUD / 校验 / CAS 冲突 / 权限风险分档。
 */
import { describe, expect, it } from 'bun:test';
import {
  createWorkflowTemplateManageTool,
  type WorkflowTemplateManageDeps,
} from '../../src/workspace/workflowTemplateManageTool';
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';
import type { WorkflowTemplate } from '../../src/workspace/types';

function runTool(tool: Tool, input: Record<string, unknown>) {
  return tool.execute(input, {} as ToolUseContext);
}

function makeDeps(initial: WorkflowTemplate[] = []) {
  const store = new Map(initial.map((t) => [t.id, t]));
  const deps: WorkflowTemplateManageDeps = {
    list: async () => [...store.values()],
    get: async (id) => store.get(id) ?? null,
    upsert: async (template) => {
      store.set(template.id, template);
      return template;
    },
    updateIfUnchanged: async (template, expected) => {
      const existing = store.get(template.id);
      if (!existing || existing.updatedAt !== expected) return false;
      store.set(template.id, template);
      return true;
    },
    remove: async (id) => store.delete(id),
  };
  return { deps, store };
}

const validSteps = [
  { id: 'a', name: 'A', description: 'A', type: 'auto', tool: 'grep' },
];

describe('workflow:manage-template', () => {
  it('create → get → list；校验失败拒绝且不落库', async () => {
    const { deps, store } = makeDeps();
    const tool = createWorkflowTemplateManageTool(deps);

    const bad = await runTool(tool, {
      action: 'create',
      template: { name: 'bad', steps: [] },
    });
    expect(bad.success).toBe(false);
    expect(store.size).toBe(0);

    const created = await runTool(tool, {
      action: 'create',
      template: { name: 'good', description: 'd', steps: validSteps },
    });
    expect(created.success).toBe(true);
    const data = created.data as {
      template: WorkflowTemplate;
      executable: boolean;
    };
    expect(data.executable).toBe(true);

    const fetched = await runTool(tool, {
      action: 'get',
      id: data.template.id,
    });
    expect(fetched.success).toBe(true);

    const listed = await runTool(tool, { action: 'list' });
    expect(listed.success).toBe(true);
    expect(
      (listed.data as { templates: Array<{ executable: boolean }> })
        .templates[0].executable
    ).toBe(true);
  });

  it('template 为数组等非对象载荷 ⇒ 明确失败（issue #2519）', async () => {
    const { deps, store } = makeDeps();
    const tool = createWorkflowTemplateManageTool(deps);
    const validateRes = await runTool(tool, {
      action: 'validate',
      template: [],
    });
    expect(validateRes.success).toBe(false);
    const createRes = await runTool(tool, {
      action: 'create',
      template: [],
    });
    expect(createRes.success).toBe(false);
    expect(store.size).toBe(0);
  });

  it('validate 返回 errors（不抛失败）', async () => {
    const { deps } = makeDeps();
    const tool = createWorkflowTemplateManageTool(deps);
    const res = await runTool(tool, {
      action: 'validate',
      steps: [{ id: 'a', name: 'A', unknown: 1 }],
    });
    expect(res.success).toBe(true);
    const data = res.data as { valid: boolean; errors: string[] };
    expect(data.valid).toBe(false);
    expect(data.errors.length).toBeGreaterThan(0);
  });

  it('update：CAS expectedUpdatedAt 失配 ⇒ 失败；匹配 ⇒ 更新并返回 executable', async () => {
    const tpl: WorkflowTemplate = {
      id: 'user_1',
      name: 'n',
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
    const { deps } = makeDeps([tpl]);
    const tool = createWorkflowTemplateManageTool(deps);

    const stale = await runTool(tool, {
      action: 'update',
      id: 'user_1',
      expectedUpdatedAt: '2025-01-01T00:00:00.000Z',
      template: { name: 'new' },
    });
    expect(stale.success).toBe(false);

    const ok = await runTool(tool, {
      action: 'update',
      id: 'user_1',
      expectedUpdatedAt: tpl.updatedAt,
      template: { name: 'new', steps: validSteps },
    });
    expect(ok.success).toBe(true);
    const updated = (ok.data as { template: WorkflowTemplate }).template;
    expect(updated.name).toBe('new');
    expect(updated.updatedAt).not.toBe(tpl.updatedAt);
  });

  it('create 允许方法论模板（缺 tool）但 executable=false', async () => {
    const { deps } = makeDeps();
    const tool = createWorkflowTemplateManageTool(deps);
    const res = await runTool(tool, {
      action: 'create',
      template: {
        name: 'manual',
        steps: [{ id: 'a', name: 'A', type: 'manual' }],
      },
    });
    expect(res.success).toBe(true);
    expect((res.data as { executable: boolean }).executable).toBe(false);
  });

  it('delete：禁止内建；不存在报 not_found；成功删除', async () => {
    const { deps } = makeDeps();
    const tool = createWorkflowTemplateManageTool(deps);
    const builtin = await runTool(tool, {
      action: 'delete',
      id: 'builtin:bug-fix',
    });
    expect(builtin.success).toBe(false);
    const missing = await runTool(tool, { action: 'delete', id: 'nope' });
    expect(missing.success).toBe(false);
    const created = await runTool(tool, {
      action: 'create',
      template: { name: 'x', steps: validSteps },
    });
    const id = (created.data as { template: WorkflowTemplate }).template.id;
    const removed = await runTool(tool, { action: 'delete', id });
    expect(removed.success).toBe(true);
  });

  it('风险分档：list/get/validate=read，写动作=write', () => {
    const tool = createWorkflowTemplateManageTool();
    expect(tool.isReadOnly?.({ action: 'list' })).toBe(true);
    expect(tool.isReadOnly?.({ action: 'get' })).toBe(true);
    expect(tool.isReadOnly?.({ action: 'validate' })).toBe(true);
    expect(tool.isReadOnly?.({ action: 'create' })).toBe(false);
    expect(tool.riskClassFor?.({ action: 'list' })).toBe('read');
    expect(tool.riskClassFor?.({ action: 'delete' })).toBe('write');
    expect(tool.isDestructive?.({ action: 'delete' })).toBe(true);
  });
});
