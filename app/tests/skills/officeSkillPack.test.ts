/**
 * 2026-12-08：办公技能包回归（office-inventory / office-generate / office-verify）。
 *
 * 守护：
 * 1. 三个技能存在且带 routingHint；
 * 2. allowedTools 必须是本仓真实注册名；
 * 3. 提示词包含可验收的关键约束（如"无法验证不得判 PASS"）。
 */
import { describe, expect, it } from 'bun:test';

import { BundledSkillLoader } from '@modules/skills/loaders/sources/BundledSkillLoader';
import { TOOL_NAME_CONSTANTS } from '../../src/tools/toolNameConstants';

const REAL_TOOLS = new Set<string>(Object.values(TOOL_NAME_CONSTANTS));

async function loadAll() {
  return new BundledSkillLoader().loadSkills();
}

async function promptOf(name: string): Promise<string> {
  const skills = await loadAll();
  const skill = skills.find((s) => s.name === name);
  expect(skill).toBeDefined();
  if (!skill || skill.impl.kind !== 'prompt') {
    throw new Error(`${name} 不是 prompt 型技能`);
  }
  const parts = await skill.impl.getPromptForCommand('', {});
  return parts.map((p) => p.text).join('\n');
}

describe('办公技能包', () => {
  it('三个办公技能均已注册且带 routingHint', async () => {
    const skills = await loadAll();
    for (const name of [
      'office-inventory',
      'office-generate',
      'office-verify',
    ]) {
      const skill = skills.find((s) => s.name === name);
      expect({ name, exists: Boolean(skill) }).toEqual({ name, exists: true });
      expect(skill?.routingHint?.trim().length).toBeGreaterThan(0);
      for (const tool of skill?.allowedTools ?? []) {
        expect({ name, tool, real: REAL_TOOLS.has(tool) }).toEqual({
          name,
          tool,
          real: true,
        });
      }
    }
  });

  it('office-inventory：硬约束 + 未实现项', async () => {
    const text = await promptOf('office-inventory');
    expect(text).toContain('最多 5 次工具调用');
    expect(text).toContain('未实现');
    expect(text).toContain('tool_search');
  });

  it('office-generate：保真限制必须如实说明', async () => {
    const text = await promptOf('office-generate');
    expect(text).toContain('原生回退');
    expect(text).toContain('页眉页脚');
    expect(text).toContain('office-verify');
  });

  it('office-verify：无法验证不得判 PASS', async () => {
    const text = await promptOf('office-verify');
    expect(text).toContain('soffice');
    expect(text).toContain('无法验证');
    expect(text).toContain('不得判 PASS');
  });

  it('doc-workflow：路由提示指向办公盘点技能', async () => {
    const skills = await loadAll();
    const doc = skills.find((s) => s.name === 'doc-workflow');
    expect(doc?.routingHint).toContain('office-inventory');
  });

  it('doc-workflow：收尾必须过 office-verify 验收', async () => {
    const text = await promptOf('doc-workflow');
    expect(text).toContain('阶段④');
    expect(text).toContain('office-verify');
    expect(text).toContain('不得判 PASS');
  });
});
