/**
 * 2026-12-08：办公技能包回归（office-inventory / office-generate / office-verify）。
 * 2026-12-19 Phase 2：扩展为渐进式技能组（router + 6 子技能），守护：
 * 1. 全部办公技能存在且带 routingHint；
 * 2. allowedTools 必须是本仓真实注册名；
 * 3. 提示词包含可验收的关键约束（如"无法验证不得判 PASS"）；
 * 4. 能力边界不漂移（不再宣称 pdf 可生成/提取、原生回退无表格/图片等过时陈述）；
 * 5. 交付位置语义一致（全局 output / 项目交付物用 write_project_file / 中间产物不进交付说明）。
 */
import { describe, expect, it } from 'bun:test';

import { BundledSkillLoader } from '@modules/skills/loaders/sources/BundledSkillLoader';
import { TOOL_CATEGORIES } from '../../src/tools/toolCategories';

// 内置 + 运行期（office:edit / doc_inspect / document_render / media_pdf_extract 等）
// 均登记在 TOOL_CATEGORIES（生成物 ∪ RUNTIME_TOOL_CATEGORIES）
const REAL_TOOLS = new Set<string>(Object.keys(TOOL_CATEGORIES));

const OFFICE_SKILLS = [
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
] as const;

const OFFICE_SUBSKILLS = [
  'office-docx',
  'office-xlsx',
  'office-pptx',
  'office-render',
  'office-recalculate',
  'office-export-pdf',
  'office-edit',
] as const;

const DELIVERY_SKILLS = [
  'doc-workflow',
  'office-generate',
  'office-verify',
  'office',
  'office-docx',
  'office-xlsx',
  'office-pptx',
  'office-recalculate',
  'office-export-pdf',
  'office-edit',
] as const;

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
  it('全部办公技能均已注册且带 routingHint，allowedTools 均为真实注册名', async () => {
    const skills = await loadAll();
    for (const name of OFFICE_SKILLS) {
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

  it('office：路由表指向全部 6 个子技能', async () => {
    const text = await promptOf('office');
    for (const name of OFFICE_SUBSKILLS) {
      expect(text).toContain(name);
    }
    expect(text).toContain('doc-workflow');
    expect(text).toContain('office-inventory');
  });

  it('office-docx / office-xlsx / office-pptx：创建技能含保真边界与校验', async () => {
    const docx = await promptOf('office-docx');
    expect(docx).toContain('doc_generate');
    expect(docx).toContain('原生回退');
    expect(docx).toContain('页眉页脚');
    expect(docx).toContain('office-verify');
    expect(docx).toContain('eastAsia');

    const xlsx = await promptOf('office-xlsx');
    expect(xlsx).toContain('doc_generate');
    expect(xlsx).toContain('单工作表');
    expect(xlsx).toContain('office-recalculate');

    const pptx = await promptOf('office-pptx');
    expect(pptx).toContain('doc_generate');
    expect(pptx).toContain('document_render');
    expect(pptx).toContain('16:9');
    expect(pptx).toContain('溢出');
  });

  it('office-render：空白/透明视为失败，缺依赖不得判 PASS', async () => {
    const text = await promptOf('office-render');
    expect(text).toContain('document_render');
    expect(text).toContain('attachToContext=true');
    expect(text).toContain('空白');
    expect(text).toContain('透明');
    expect(text).toContain('soffice');
    expect(text).toContain('不得判 PASS');
    expect(text).toContain('临时');
  });

  it('office-recalculate：缺依赖如实报无法重算，不回退常量', async () => {
    const text = await promptOf('office-recalculate');
    expect(text).toContain('file_convert');
    expect(text).toContain('target_format="xlsx"');
    expect(text).toContain('无法重算');
    expect(text).toContain('不得把公式替换成常量');
  });

  it('office-export-pdf：校验 %PDF-，导出成功 ≠ 视觉验收通过', async () => {
    const text = await promptOf('office-export-pdf');
    expect(text).toContain('file_convert');
    expect(text).toContain('target_format="pdf"');
    expect(text).toContain('%PDF-');
    expect(text).toContain('导出成功 ≠ 版式验收通过');
    expect(text).toContain('LibreOffice');
  });

  it('office-edit：另存副本、不覆盖原文件、禁止 Markdown 重建冒充编辑', async () => {
    const text = await promptOf('office-edit');
    expect(text).toContain('office:edit');
    expect(text).toContain('原文件永不修改');
    expect(text).toContain('Markdown 重建冒充编辑');
    expect(text).toContain('officecli');
    expect(text).toContain('OOXML');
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

  it('office-verify：优先用真实工具，无法验证不得判 PASS', async () => {
    const text = await promptOf('office-verify');
    expect(text).toContain('doc_inspect');
    expect(text).toContain('document_render');
    expect(text).toContain('attachToContext=true');
    expect(text).toContain('image_analysis');
    expect(text).toContain('溢出');
    expect(text).toContain('file_convert');
    expect(text).toContain('soffice');
    expect(text).toContain('无法验证');
    expect(text).toContain('不得判 PASS');
    // pdf 工具仅支持 generate；extract/info 不可用
    expect(text).toContain('仅支持 generate');
    // bash 只能作为 fallback
    expect(text).toContain('fallback');
  });

  it('能力边界不漂移：不允许过时的 pdf / 原生回退陈述', async () => {
    for (const name of OFFICE_SKILLS) {
      const text = await promptOf(name);
      expect({ name, stale: text.includes('生成/提取') }).toEqual({
        name,
        stale: false,
      });
      expect({ name, stale: text.includes('docx/pptx/html/pdf') }).toEqual({
        name,
        stale: false,
      });
      expect({
        name,
        stale: text.includes('无目录、页眉页脚、图表、图片、复杂表格'),
      }).toEqual({ name, stale: false });
    }
  });

  it('交付语义一致：产物默认落全局 output，项目交付物用 write_project_file', async () => {
    for (const name of DELIVERY_SKILLS) {
      const text = await promptOf(name);
      expect({ name, output: text.includes('~/.pyapp/output/') }).toEqual({
        name,
        output: true,
      });
      expect({
        name,
        projectFile: text.includes('write_project_file'),
      }).toEqual({ name, projectFile: true });
    }
    for (const name of [
      'doc-workflow',
      'office-recalculate',
      'office-export-pdf',
    ]) {
      const text = await promptOf(name);
      expect(text).toContain('不写进交付说明');
    }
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
