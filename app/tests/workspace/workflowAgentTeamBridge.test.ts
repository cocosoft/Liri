/**
 * Phase 2 Task 2-3：工作流 ↔ agent / team_task 步骤桥接。
 * 锁：校验 kind、装配映射、Provider 经公开工具路径执行（agent/kanban）、策略 fail-closed。
 */
import { describe, expect, it } from 'bun:test';
import { validateWorkflowTemplateSteps } from '@openliri/service/runtime/api/workflowTemplateValidation';
import { WorkflowEngine } from '@openliri/workflow';
import { WorkflowTemplateProvider } from '../../src/workspace/WorkflowTemplateProvider';
import {
  templateToDefinition,
  templateWorkflowName,
} from '../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate, WorkflowStep } from '../../src/workspace/types';

const effects: Record<string, 'none' | 'local' | 'external'> = {
  grep: 'none',
  agent: 'external',
  kanban: 'local',
};
const resolveEffect = (tool: string) => effects[tool];

function tpl(
  id: string,
  steps: WorkflowStep[],
  extra: Partial<WorkflowTemplate> = {}
): WorkflowTemplate {
  return {
    id,
    name: id,
    description: id,
    category: 'custom',
    steps,
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  };
}

describe('Task 2-3：工作流 kind 校验与装配', () => {
  it('validate：kind 允许 tool/agent/team_task；非法值拒绝', () => {
    const ok = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        description: 'A',
        type: 'auto',
        kind: 'agent',
      },
      {
        id: 'b',
        name: 'B',
        description: 'B',
        type: 'auto',
        kind: 'team_task',
        dependsOn: ['a'],
      },
    ]);
    expect(ok.ok).toBe(true);

    const bad = validateWorkflowTemplateSteps([
      { id: 'a', name: 'A', description: 'A', type: 'auto', kind: 'swarm' },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(';')).toContain('kind');
  });

  it('装配：agent → tool=agent；team_task → tool=kanban；无需显式 tool', () => {
    const definition = templateToDefinition(
      tpl('bridge', [
        {
          id: 'research',
          name: '调研',
          description: '调研',
          type: 'auto',
          tool: 'grep',
        },
        {
          id: 'delegate',
          name: '委派',
          description: '委派子代理',
          type: 'auto',
          kind: 'agent',
          dependsOn: ['research'],
          params: {
            prompt: { $ref: 'steps.research.output.text' },
            subagent_type: 'explore',
          },
        },
        {
          id: 'board',
          name: '建任务',
          description: '建任务板条目',
          type: 'auto',
          kind: 'team_task',
          dependsOn: ['delegate'],
          params: {
            title: { $ref: 'steps.delegate.output.data.result' },
            writeScopes: ['src/workflow'],
          },
        },
      ])
    );
    expect(definition).not.toBeNull();
    expect(definition!.steps.map((s) => s.tool)).toEqual([
      'grep',
      'agent',
      'kanban',
    ]);
    expect(definition!.steps.map((s) => s.kind)).toEqual([
      undefined,
      'agent',
      'team_task',
    ]);
  });
});

describe('Task 2-3：Provider 经公开工具执行 agent/team_task', () => {
  it('tool → agent → team_task 端到端：$ref 注入输出 + 默认 action=create', async () => {
    const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        tpl(
          'e2e',
          [
            {
              id: 'load',
              name: '取数',
              description: '取数',
              type: 'auto',
              tool: 'grep',
              params: { pattern: 'todo' },
            },
            {
              id: 'agentStep',
              name: '代理',
              description: '委派代理',
              type: 'auto',
              kind: 'agent',
              dependsOn: ['load'],
              params: { prompt: { $ref: 'steps.load.output.text' } },
            },
            {
              id: 'taskStep',
              name: '任务',
              description: '创建任务板',
              type: 'auto',
              kind: 'team_task',
              dependsOn: ['agentStep'],
              params: {
                title: { $ref: 'steps.agentStep.output.data.result' },
                writeScopes: ['src'],
              },
            },
          ],
          { policy: { allowSideEffects: 'external' } }
        ),
      ],
      async (tool, params) => {
        calls.push({ tool, params });
        if (tool === 'grep') return { text: 'grounded' };
        if (tool === 'agent')
          return { success: true, data: { result: 'done' } };
        if (tool === 'kanban')
          return { success: true, data: { cardId: 'kb1' } };
        return { ok: true };
      },
      resolveEffect
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(templateWorkflowName('e2e'), {});
    expect(result.stopReason).toBe('completed');
    expect(calls.map((c) => c.tool)).toEqual(['grep', 'agent', 'kanban']);
    expect(calls[1].params).toMatchObject({
      description: '委派代理',
      prompt: 'grounded',
    });
    expect(calls[2].params).toMatchObject({
      action: 'create',
      title: 'done',
      writeScopes: ['src'],
    });
  });

  it('默认策略 none：agent 步骤（external）执行前整体拒绝，不产生任何调用', async () => {
    const calls: string[] = [];
    const provider = new WorkflowTemplateProvider(
      () => [
        tpl('denied', [
          {
            id: 'a',
            name: 'A',
            description: 'A',
            type: 'auto',
            kind: 'agent',
            params: { prompt: 'x' },
          },
        ]),
      ],
      async (tool) => {
        calls.push(tool);
        return { ok: true };
      },
      resolveEffect
    );
    const engine = new WorkflowEngine();
    engine.registerProvider(provider);

    const result = await engine.execute(templateWorkflowName('denied'), {});
    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('agent');
    expect(calls).toEqual([]);
  });
});
