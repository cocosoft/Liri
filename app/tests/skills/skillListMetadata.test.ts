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
    expect(entry).toEqual({ name: 'x', description: 'd' });
    expect(entry).not.toHaveProperty('whenToUse');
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
});
