/**
 * 工作流模板 `steps` 结构校验单测（2026-12-26，Phase 0 Task 0-2）
 *
 * 锁：合法结构通过；非法结构（非数组/空/未知字段/重复 id/缺 name/非法 type/空 tool/
 * 非对象 params/悬空依赖/自依赖/成环）全部 fail-loud 且报错可定位。
 */
import { describe, expect, it } from 'bun:test';
import {
  validateWorkflowTemplateControls,
  validateWorkflowTemplateSteps,
} from '@openliri/service/runtime/api/workflowTemplateValidation';

describe('validateWorkflowTemplateSteps', () => {
  it('合法步骤（含 params / dependsOn / 无 tool 的方法论步骤）⇒ ok', () => {
    const res = validateWorkflowTemplateSteps([
      {
        id: 'search',
        name: '检索',
        description: '搜索资料',
        type: 'auto',
        tool: 'grep',
        params: { pattern: 'TODO' },
      },
      {
        id: 'summary',
        name: '汇总',
        type: 'manual',
      },
      {
        id: 'write',
        name: '写报告',
        type: 'review',
        tool: 'file_write',
        dependsOn: ['search', 'summary'],
        params: {
          path: 'out.md',
          content: { $ref: 'steps.search.output.text' },
        },
      },
    ]);

    expect(res).toEqual({ ok: true, errors: [] });
  });

  it('非数组 / 空数组 ⇒ 拒绝', () => {
    expect(validateWorkflowTemplateSteps(undefined)).toEqual({
      ok: false,
      errors: ['steps 必须是数组'],
    });
    expect(validateWorkflowTemplateSteps({})).toEqual({
      ok: false,
      errors: ['steps 必须是数组'],
    });
    expect(validateWorkflowTemplateSteps([])).toEqual({
      ok: false,
      errors: ['steps 不能为空'],
    });
  });

  it('未知字段 / 类型错误 / 空 tool ⇒ 拒绝且报错带路径', () => {
    const res = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        typoField: 1,
        type: 'bogus',
        tool: '   ',
        params: [],
        estimatedMinutes: -1,
      },
      { id: '', name: '无名 id' },
      { id: 'a', name: '' },
      'not-an-object',
    ]);

    expect(res.ok).toBe(false);
    expect(res.errors).toContain('steps[0] 含未知字段: typoField');
    expect(res.errors).toContain('steps[0].type 必须是 manual | auto | review');
    expect(res.errors).toContain('steps[0].tool 必须是非空字符串');
    expect(res.errors).toContain('steps[0].params 必须是对象');
    expect(res.errors).toContain('steps[0].estimatedMinutes 必须是非负数');
    expect(res.errors).toContain('steps[1].id 必须是非空字符串');
    expect(res.errors).toContain('steps[2].id 重复: a');
    expect(res.errors).toContain('steps[2].name 必须是非空字符串');
    expect(res.errors).toContain('steps[3] 必须是对象');
  });

  it('dependsOn：悬空引用 / 自依赖 / 成环 ⇒ 拒绝', () => {
    const missing = validateWorkflowTemplateSteps([
      { id: 'a', name: 'A', dependsOn: ['ghost'] },
    ]);
    expect(missing.ok).toBe(false);
    expect(missing.errors).toContain('步骤 a 依赖了不存在的步骤: ghost');

    const self = validateWorkflowTemplateSteps([
      { id: 'a', name: 'A', dependsOn: ['a'] },
    ]);
    expect(self.ok).toBe(false);
    expect(self.errors).toContain('步骤 a 不能依赖自身');

    const cycle = validateWorkflowTemplateSteps([
      { id: 'a', name: 'A', dependsOn: ['b'] },
      { id: 'b', name: 'B', dependsOn: ['a'] },
    ]);
    expect(cycle.ok).toBe(false);
    expect(cycle.errors.some((e) => e.includes('步骤依赖成环:'))).toBe(true);
  });

  it('Phase 1 控制字段：合法结构通过；非法 timeout/retry/when/forEach/onError 拒绝', () => {
    const ok = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        timeoutMs: 100,
        retry: { maxAttempts: 2, backoffMs: 10 },
        when: { ref: 'steps.x.output.flag', op: 'equals', value: true },
        forEach: { ref: 'steps.x.output.items', concurrency: 2 },
        onError: 'continue',
      },
    ]);
    expect(ok).toEqual({ ok: true, errors: [] });

    const bad = validateWorkflowTemplateSteps([
      {
        id: 'a',
        name: 'A',
        timeoutMs: 0,
        retry: { maxAttempts: 0, backoffMs: -1 },
        when: { ref: '', op: 'nope' },
        forEach: { ref: '', concurrency: 0 },
        onError: 'skip',
      },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join('; ')).toContain('timeoutMs');
    expect(bad.errors.join('; ')).toContain('retry.maxAttempts');
    expect(bad.errors.join('; ')).toContain('when.ref');
    expect(bad.errors.join('; ')).toContain('forEach.concurrency');
    expect(bad.errors.join('; ')).toContain('onError');
  });

  it('validateWorkflowTemplateControls：policy / maxConcurrency', () => {
    expect(validateWorkflowTemplateControls({})).toEqual({
      ok: true,
      errors: [],
    });
    expect(
      validateWorkflowTemplateControls({
        policy: { allowSideEffects: 'external' },
        maxConcurrency: 2,
      })
    ).toEqual({ ok: true, errors: [] });
    const bad = validateWorkflowTemplateControls({
      policy: { allowSideEffects: 'root' },
      maxConcurrency: 0,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join('; ')).toContain('allowSideEffects');
    expect(bad.errors.join('; ')).toContain('maxConcurrency');
  });
});
