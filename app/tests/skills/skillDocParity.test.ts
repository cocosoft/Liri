/**
 * 2026-12-08：内置技能清单「代码 ↔ 文档」一致性门禁。
 *
 * 缺陷背景：`BundledSkillLoader` 新增 `doc-workflow` 后，两份文档仍写「10 个」。
 * 本用例守护 `BUNDLED_SKILL_NAMES` 与两份文档的 `SKILL_LIST` 标记一致。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { BUNDLED_SKILL_NAMES } from '@modules/skills/loaders/sources/BundledSkillLoader';

const ROOT = resolve(import.meta.dir, '../../..');
const DOCS = [
  resolve(ROOT, 'app/docs/SKILLS.md'),
  resolve(ROOT, 'app/docs/插件系统/skills.md'),
];
const MARKER = /<!--\s*SKILL_LIST:\s*([^>]*?)\s*-->/;

function parseDocNames(text: string): string[] | null {
  const m = MARKER.exec(text);
  if (!m) return null;
  return m[1]!
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

describe('内置技能清单：代码 ↔ 文档', () => {
  it('BUNDLED_SKILL_NAMES 非空且包含办公技能（含渐进式子技能）', () => {
    expect(BUNDLED_SKILL_NAMES.length).toBeGreaterThanOrEqual(22);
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
      expect(BUNDLED_SKILL_NAMES).toContain(name);
    }
  });

  for (const doc of DOCS) {
    it(`文档名单与代码一致：${doc.replace(ROOT, '')}`, () => {
      const text = readFileSync(doc, 'utf-8');
      const names = parseDocNames(text);
      expect(names).not.toBeNull();
      expect(names).toEqual([...BUNDLED_SKILL_NAMES]);
    });
  }

  it('自证：缺少标记 ⇒ 解析为 null（门禁不会恒真）', () => {
    expect(parseDocNames('没有标记的文档')).toBeNull();
  });
});
