/**
 * #1914：workflow:manage-template 失败分支 failureKind 必须属于统一枚举。
 */
import { describe, expect, it } from 'bun:test';
import { isToolFailureKind } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  createWorkflowTemplateManageTool,
  type WorkflowTemplateManageDeps,
} from '../../src/workspace/workflowTemplateManageTool';
import type { Tool, ToolUseContext } from '@modules/tools/types/Tool';

function makeDeps(): WorkflowTemplateManageDeps {
  return {
    list: async () => [],
    get: async () => null,
    upsert: async (t) => t,
    updateIfUnchanged: async () => true,
    remove: async () => true,
  };
}

async function run(tool: Tool, input: Record<string, unknown>) {
  return tool.execute(input, {} as ToolUseContext);
}

describe('#1914 workflow:manage-template failureKind 合法性', () => {
  it('所有失败分支 failureKind 均通过 isToolFailureKind', async () => {
    const tool = createWorkflowTemplateManageTool(makeDeps());
    const failures = [
      await run(tool, { action: 'get' }),
      await run(tool, { action: 'create', template: { steps: [] } }),
      await run(tool, {
        action: 'create',
        template: { name: 'bad', steps: [] },
      }),
      await run(tool, { action: 'update' }),
      await run(tool, { action: 'update', id: 'builtin:bug-fix' }),
      await run(tool, { action: 'delete' }),
      await run(tool, { action: 'delete', id: 'builtin:bug-fix' }),
      await run(tool, { action: 'unknown' }),
    ];
    for (const res of failures) {
      expect(res.success).toBe(false);
      const kind = (res as { failureKind?: unknown }).failureKind;
      expect(isToolFailureKind(kind)).toBe(true);
    }
  });
});
