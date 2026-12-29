/** #1928：步骤 id 不允许点号/空白（引用语法歧义）。 */
import { describe, expect, it } from 'bun:test';
import { validateWorkflowTemplateSteps } from '@openliri/service/runtime/api/workflowTemplateValidation';

describe('#1928 步骤 id 校验', () => {
  it('点号/空白 id 被拒绝；冒号/连字符合法', () => {
    const bad = validateWorkflowTemplateSteps([
      { id: 'doc.create', name: 'A', tool: 'grep' },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.errors.join('; ')).toContain('不能包含点号或空白字符');
    const ok = validateWorkflowTemplateSteps([
      { id: 'doc:create-docx', name: 'A', tool: 'grep' },
    ]);
    expect(ok).toEqual({ ok: true, errors: [] });
  });
});
