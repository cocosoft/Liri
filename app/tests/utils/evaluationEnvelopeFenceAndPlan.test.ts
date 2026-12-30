/**
 * validatePlanArtifactMarkdown 围栏代码块跳过回归（issue #2268）。
 */
import { describe, expect, it } from 'bun:test';
import { validatePlanArtifactMarkdown } from '@openliri/infra/utils/contracts/planArtifact';

describe('validatePlanArtifactMarkdown 代码围栏（issue #2268）', () => {
  it('仅代码块内的 # 标题不满足必需章节；真实标题通过', () => {
    const fencedOnly = [
      '# 登录计划',
      '```md',
      '# 目标',
      '# 范围',
      '# 关键决策与假设',
      '# 接口或数据变化',
      '# 测试与验收',
      '# 风险',
      '```',
    ].join('\n');
    const bad = validatePlanArtifactMarkdown(fencedOnly);
    expect(bad.ok).toBe(false);
    expect(bad.missing.length).toBeGreaterThan(0);

    const tildeFence = [
      '# 登录计划',
      '~~~',
      '# 目标',
      '# 范围',
      '# 关键决策与假设',
      '# 接口或数据变化',
      '# 测试与验收',
      '# 风险',
      '~~~',
    ].join('\n');
    expect(validatePlanArtifactMarkdown(tildeFence).ok).toBe(false);

    const good = [
      '# 登录计划',
      '## 目标',
      '## 范围',
      '## 关键决策与假设',
      '## 接口或数据变化',
      '## 测试与验收',
      '## 风险',
      '```md',
      '# 示例标题（代码内）',
      '```',
    ].join('\n');
    expect(validatePlanArtifactMarkdown(good)).toEqual({
      ok: true,
      missing: [],
      message: '',
    });
  });
});
