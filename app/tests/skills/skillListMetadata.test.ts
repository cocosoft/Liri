/**
 * 2026-12-08：skill(op=list) 元数据回归。
 *
 * 此前列表只有 name+description，模型无法判断"能否用/需要哪些工具/传什么参数"，
 * 只能再 skill_view 一次。本用例守护新增的 whenToUse / allowedTools / argumentHint /
 * routingHint / userInvocable，并验证空字段不臆造。
 */
import { describe, expect, it } from 'bun:test';

import { BundledSkillLoader } from '@modules/skills/loaders/sources/BundledSkillLoader';
import { toSkillListEntry } from '@openliri/tool-agent/SkillTool/SkillListTool';

describe('skill(op=list) 元数据', () => {
  it('空字段不输出（缺失不臆造）', () => {
    const entry = toSkillListEntry({
      name: 'x',
      description: 'd',
    } as never);
    // #2668：缺失 whenToUse 时回落 description（便于列表路由）
    expect(entry).toEqual({ name: 'x', description: 'd', whenToUse: 'd' });
    expect(entry).not.toHaveProperty('allowedTools');
  });

  it('完整字段按需输出', () => {
    const entry = toSkillListEntry({
      name: 'office-verify',
      description: 'd',
      whenToUse: '生成后验收',
      allowedTools: ['bash', 'pdf'],
      argumentHint: '<文件路径>',
      routingHint: '文档验收',
      userInvocable: false,
    } as never);
    expect(entry).toEqual({
      name: 'office-verify',
      description: 'd',
      whenToUse: '生成后验收',
      allowedTools: ['bash', 'pdf'],
      argumentHint: '<文件路径>',
      routingHint: '文档验收',
      userInvocable: false,
    });
  });

  it('内置办公技能在列表中带路由与工具元数据', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const entries = skills.map((s) => toSkillListEntry(s));
    const verify = entries.find((e) => e.name === 'office-verify');
    expect(verify?.routingHint).toBeTruthy();
    expect(verify?.allowedTools).toContain('bash');
    expect(
      entries.find((e) => e.name === 'office-inventory')?.whenToUse
    ).toBeTruthy();
  });

  it('prompt 型技能输出硬边界，示例按需透传（P1-1）', () => {
    const entry = toSkillListEntry({
      name: 'office-generate',
      description: 'd',
      examples: ['做一份 8 页的产品发布方案（pptx）'],
      impl: { kind: 'prompt' },
    } as never);
    expect(entry.limits).toContain('不执行 shell（仅注入提示词与命令模板）');
    expect(entry.examples).toEqual(['做一份 8 页的产品发布方案（pptx）']);
  });

  it('内置办公技能带示例与硬边界（P1-1）', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const entries = skills.map((s) => toSkillListEntry(s));
    for (const name of [
      'doc-workflow',
      'office-inventory',
      'office-generate',
      'office-verify',
      'office',
      'office-docx',
      'office-xlsx',
      'office-pptx',
      'office-render',
      'office-recalculate',
      'office-export-pdf',
      'office-edit',
    ]) {
      const entry = entries.find((e) => e.name === name);
      expect(entry?.examples?.length).toBeGreaterThan(0);
      expect(entry?.limits).toContain('不执行 shell（仅注入提示词与命令模板）');
    }
  });
});
