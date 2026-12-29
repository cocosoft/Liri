/**
 * #1907 / #1908：模板步骤控制字段组合校验（else 必须配 when、evaluate/evaluator 互斥、forEach 不得搭载评估门）。
 */
import { describe, expect, it } from 'bun:test';
import { validateWorkflowTemplateSteps } from '@openliri/service/runtime/api/workflowTemplateValidation';

describe('#1907/#1908 控制字段组合校验', () => {
  const base = (extra: Record<string, unknown>) => [
    { id: 'a', name: 'A', tool: 'grep', ...extra },
  ];

  it('else 必须与 when 同时声明；有 when 的 else 合法', () => {
    const missingWhen = validateWorkflowTemplateSteps(
      base({ else: { tool: 'grep' } })
    );
    expect(missingWhen.ok).toBe(false);
    expect(missingWhen.errors.join('; ')).toContain(
      'else 必须与 when 同时声明'
    );

    const ok = validateWorkflowTemplateSteps(
      base({
        when: { ref: 'steps.a.output.ok', op: 'equals', value: false },
        else: { tool: 'grep' },
      })
    );
    expect(ok).toEqual({ ok: true, errors: [] });
  });

  it('evaluate 与 evaluator 不得同时声明（含 loop 内）', () => {
    const stepDual = validateWorkflowTemplateSteps(
      base({
        evaluate: { tool: 'grep' },
        evaluator: { tool: 'grep' },
      })
    );
    expect(stepDual.ok).toBe(false);
    expect(stepDual.errors.join('; ')).toContain(
      '不能同时声明 evaluate 与 evaluator'
    );

    const loopDual = validateWorkflowTemplateSteps(
      base({
        loop: {
          maxIterations: 2,
          evaluate: { tool: 'grep' },
          evaluator: { tool: 'grep' },
        },
      })
    );
    expect(loopDual.ok).toBe(false);
    expect(loopDual.errors.join('; ')).toContain(
      'loop 不能同时声明 evaluator 与 evaluate'
    );
  });

  it('forEach 不得同时声明 evaluate/evaluator', () => {
    for (const gate of [
      { evaluate: { tool: 'grep' } },
      { evaluator: { tool: 'grep' } },
    ]) {
      const res = validateWorkflowTemplateSteps(
        base({ forEach: { ref: 'steps.x.output.items' }, ...gate })
      );
      expect(res.ok).toBe(false);
      expect(res.errors.join('; ')).toContain(
        'forEach 不能与 evaluate/evaluator 同时声明'
      );
    }
  });

  it('#1930：普通步骤仅声明 criteria 被拒绝；搭配 evaluate/loop 通过', () => {
    const bare = validateWorkflowTemplateSteps(
      base({ criteria: ['必须通过验收'] })
    );
    expect(bare.ok).toBe(false);
    expect(bare.errors.join('; ')).toContain(
      'criteria 必须与 evaluate/evaluator 或 loop 同时声明'
    );
    const withEvaluate = validateWorkflowTemplateSteps(
      base({ criteria: ['必须通过验收'], evaluate: { tool: 'grep' } })
    );
    expect(withEvaluate).toEqual({ ok: true, errors: [] });
    const withLoop = validateWorkflowTemplateSteps(
      base({
        criteria: ['必须通过验收'],
        loop: {
          maxIterations: 2,
          until: { ref: 'steps.a.output.ok', op: 'truthy' },
        },
      })
    );
    expect(withLoop).toEqual({ ok: true, errors: [] });
  });

  it('#1917：else.kind=agent/team_task 可省略 tool，tool 分支仍必填', () => {
    for (const kind of ['agent', 'team_task']) {
      const ok = validateWorkflowTemplateSteps(
        base({
          when: { ref: 'steps.a.output.ok', op: 'equals', value: false },
          else: { kind },
        })
      );
      expect(ok).toEqual({ ok: true, errors: [] });
    }
    const missingTool = validateWorkflowTemplateSteps(
      base({
        when: { ref: 'steps.a.output.ok', op: 'equals', value: false },
        else: { kind: 'tool' },
      })
    );
    expect(missingTool.ok).toBe(false);
    expect(missingTool.errors.join('; ')).toContain(
      'else.tool 必须是非空字符串'
    );
  });
});
