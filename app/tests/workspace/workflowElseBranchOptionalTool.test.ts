/**
 * #1917：else.kind=agent/team_task 无 tool 时装配层按主步骤同口径解析有效工具。
 */
import { describe, expect, it } from 'bun:test';
import { templateToDefinition } from '../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate } from '../../src/workspace/types';

function template(elseSpec: Record<string, unknown>): WorkflowTemplate {
  return {
    id: 'user_t',
    name: 't',
    description: '',
    category: 'custom',
    steps: [
      {
        id: 'branch',
        name: 'branch',
        description: 'branch',
        type: 'auto',
        tool: 'read:only',
        when: { ref: 'steps.a.output.ok', op: 'equals', value: false },
        else: elseSpec,
      } as never,
    ],
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tags: [],
  };
}

describe('#1917 else branch 有效工具装配', () => {
  it('else.kind=agent/team_task 无 tool ⇒ 映射 agent/kanban', () => {
    const agent = templateToDefinition(template({ kind: 'agent' }));
    expect(agent?.steps[0]?.else?.tool).toBe('agent');
    const team = templateToDefinition(template({ kind: 'team_task' }));
    expect(team?.steps[0]?.else?.tool).toBe('kanban');
  });

  it('else tool 分支缺失 tool ⇒ 不可执行（null）', () => {
    expect(templateToDefinition(template({ kind: 'tool' }))).toBeNull();
  });
});
