/**
 * 2026-12-08：技能注入块——domain 技能带一行 `<when>`，core 技能保持名字-only。
 */
import { describe, expect, it } from 'bun:test';

import { renderAvailableSkillsBlock } from '@modules/skills/services/SkillInjectionService';

function skill(name: string, routingHint?: string) {
  return { name, routingHint } as never;
}

describe('技能注入块（渐进披露 + 路由提示）', () => {
  it('core 技能只列名字', () => {
    const block = renderAvailableSkillsBlock([skill('debug')]);
    expect(block).toContain('<skill><name>debug</name></skill>');
    expect(block).not.toContain('<when>');
  });

  it('domain 技能带 routingHint', () => {
    const block = renderAvailableSkillsBlock([
      skill('office-verify', '文档验收/渲染/页数检查'),
    ]);
    expect(block).toContain('<name>office-verify</name>');
    expect(block).toContain('<when>文档验收/渲染/页数检查</when>');
  });

  it('XML 特殊字符被转义', () => {
    const block = renderAvailableSkillsBlock([skill('x', 'a&b<c')]);
    expect(block).toContain('a&amp;b&lt;c');
    expect(block).not.toContain('a&b<c');
  });

  it('空列表不产生注入块', () => {
    expect(renderAvailableSkillsBlock([])).toBe('');
  });

  it('token 预算：14 个技能 + 4 条 routingHint 仍保持短块', () => {
    const names = Array.from({ length: 14 }, (_, i) => skill(`skill-${i}`));
    names[0] = skill('office-inventory', '盘点办公能力/评估办公模块');
    names[1] = skill('office-generate', '做周报/PPT/方案/纪要/报告');
    names[2] = skill('office-verify', '文档验收/渲染/页数检查');
    names[3] = skill('doc-workflow', '做文档/做PPT/做周报');
    const block = renderAvailableSkillsBlock(names);
    // 名字 + 4 条 when + 一行用法提示；按 ~4 字符/token 粗估 < 600 tokens
    expect(block.length).toBeLessThan(1200);
  });
});
