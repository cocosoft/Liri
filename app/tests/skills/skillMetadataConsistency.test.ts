/**
 * T5：技能元数据一致性门禁。
 *
 * - office-verify / office-render / office-edit 的 allowedTools 与描述/提示词一致；
 * - allowedTools 明确为使用建议（不宣称执行期强制）；
 * - compact 列表（默认）小于完整列表；完整元数据按需获取；
 * - <available_skills> 含 one-line compact description；
 * - skill 进入默认披露面（默认会话有技能时无需额外 tool_search）。
 */
import { describe, expect, it } from 'bun:test';

import { BundledSkillLoader } from '@modules/skills/loaders/sources/BundledSkillLoader';
import { renderAvailableSkillsBlock } from '@modules/skills/services/SkillInjectionService';
import {
  toCompactSkillListEntry,
  toSkillListEntry,
} from '@openliri/tool-agent/SkillTool/SkillListTool';
import {
  DEFAULT_DISCLOSURE_TOOLS,
  isInDefaultDisclosure,
} from '../../src/tools/toolCategories';
import { TOOL_CATEGORIES } from '../../src/tools/toolCategories';

const REAL_TOOLS = new Set<string>(Object.keys(TOOL_CATEGORIES));

describe('技能元数据一致性（T5）', () => {
  it('allowedTools 均为真实注册名，不使用 shell 却声明自相矛盾的 limits', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    for (const skill of skills) {
      for (const tool of skill.allowedTools ?? []) {
        expect(REAL_TOOLS.has(tool)).toBe(true);
      }
      const limits = toSkillListEntry(skill).limits ?? [];
      expect(limits[0]).toContain('不执行 shell');
      for (const limit of limits) {
        expect(limit).not.toContain('实际工具调用仍遵循 allowedTools');
      }
      expect(limits).toContain('allowedTools 为使用建议，不是执行期强制白名单');
    }
  });

  it('office-verify / office-render / office-edit 的 allowedTools 覆盖描述中的核心工具', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const byName = new Map(skills.map((s) => [s.name, s]));
    const verify = byName.get('office-verify');
    const render = byName.get('office-render');
    const edit = byName.get('office-edit');
    expect(verify?.allowedTools).toEqual(
      expect.arrayContaining([
        'doc_inspect',
        'document_render',
        'media_pdf_extract',
        'file_convert',
      ])
    );
    expect(render?.allowedTools).toEqual(
      expect.arrayContaining([
        'doc_inspect',
        'document_render',
        'image_analysis',
      ])
    );
    expect(edit?.allowedTools).toEqual(
      expect.arrayContaining(['office:edit', 'file_read', 'write_project_file'])
    );
    for (const skill of [verify, render, edit]) {
      for (const tool of skill?.allowedTools ?? []) {
        expect(REAL_TOOLS.has(tool)).toBe(true);
      }
    }
  });

  it('技能随 pack 元数据分发（office-* / doc-workflow → office-doc）', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    for (const skill of skills) {
      if (skill.name === 'doc-workflow' || skill.name.startsWith('office')) {
        expect(skill.pack).toBe('office-doc');
      }
    }
  });

  it('compact 列表默认更小；完整元数据保留 allowedTools/examples/limits', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const office = skills.find((s) => s.name === 'office-verify');
    expect(office).toBeDefined();
    const compact = toCompactSkillListEntry(office!);
    const full = toSkillListEntry(office!);
    expect(compact.name).toBe('office-verify');
    expect(compact.description.length).toBeLessThanOrEqual(121);
    expect(compact).not.toHaveProperty('allowedTools');
    expect(compact).not.toHaveProperty('examples');
    expect(compact).not.toHaveProperty('limits');
    expect(full.allowedTools).toContain('doc_inspect');
    expect(full.examples?.length).toBeGreaterThan(0);
    expect(JSON.stringify(compact).length).toBeLessThan(
      JSON.stringify(full).length
    );
  });

  it('<available_skills> 注入一行 compact description，预算受控', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const block = renderAvailableSkillsBlock(skills);
    expect(block).toContain('<available_skills>');
    expect(block).toContain('<desc>');
    const officeLine = block
      .split('\n')
      .find((line) => line.includes('office-verify'));
    expect(officeLine).toBeDefined();
    expect(officeLine!.length).toBeLessThan(500);
    expect(block.length).toBeLessThan(12000);
  });

  it('skill 已纳入默认披露面（默认会话无需额外 tool_search 才能发现技能入口）', () => {
    expect(DEFAULT_DISCLOSURE_TOOLS.has('skill')).toBe(true);
    expect(isInDefaultDisclosure('skill')).toBe(true);
  });
});
