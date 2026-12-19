/**
 * OOXML 结构校验内核回归（2026-12-19，Phase 1 T1-2）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNativeDocx,
  createNativePptx,
  createNativeXlsx,
} from '@openliri/tool-office';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import { buildZip } from '../fixtures/zipBuilder';

describe('validateOoxmlBuffer · 合法 OOXML', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ooxml-validate-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('docx：计数（段落/表格）与 contains 文本断言', () => {
    const file = createNativeDocx(
      '报告',
      '# 标题\n\n正文段落\n\n| A | B |\n|---|---|\n| 1 | 2 |',
      dir
    );
    const result = validateOoxmlBuffer(readFileSync(file.filePath), {
      contains: ['正文段落', '1'],
    });
    expect(result.valid).toBe(true);
    expect(result.format).toBe('docx');
    expect(result.stats.tables).toBe(1);
    expect(result.stats.paragraphs).toBeGreaterThan(0);
    expect(result.issues).toEqual([]);
  });

  it('xlsx：工作表/单元格/公式计数', () => {
    const file = createNativeXlsx(
      '销售',
      '| 名称 | 金额 |\n|---|---|\n| A | 100 |\n| B | =SUM(B2:B2) |',
      dir
    );
    const result = validateOoxmlBuffer(readFileSync(file.filePath), {
      contains: ['名称', '10'],
    });
    expect(result.valid).toBe(true);
    expect(result.format).toBe('xlsx');
    expect(result.stats.sheets).toBe(1);
    expect(result.stats.cells).toBeGreaterThan(0);
    expect(result.stats.formulas).toBe(1);
  });

  it('pptx：幻灯片计数', () => {
    const file = createNativePptx(
      '演示',
      '# 第一页\n- 要点A\n---\n# 第二页\n内容B',
      dir
    );
    const result = validateOoxmlBuffer(readFileSync(file.filePath), {
      contains: ['要点A', '内容B'],
    });
    expect(result.valid).toBe(true);
    expect(result.format).toBe('pptx');
    expect(result.stats.slides).toBe(2);
  });

  it('contains 未命中 ⇒ CONTAINS_MISSING', () => {
    const file = createNativeDocx('报告', '只有这段正文', dir);
    const result = validateOoxmlBuffer(readFileSync(file.filePath), {
      contains: ['不存在的文本'],
    });
    expect(result.valid).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain('CONTAINS_MISSING');
  });
});

describe('validateOoxmlBuffer · 非法/损坏结构', () => {
  it('非 zip 输入 ⇒ ZIP_INVALID（不抛异常）', () => {
    const result = validateOoxmlBuffer(Buffer.from('not a zip'));
    expect(result.valid).toBe(false);
    expect(result.issues[0]?.code).toBe('ZIP_INVALID');
  });

  it('重复成员 + 缺失 rels 目标 + 未声明的 Override part 均能定位', () => {
    const docx = buildZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types>' +
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
            '<Override PartName="/word/missing.xml" ContentType="application/xml"/>' +
            '</Types>'
        ),
      },
      {
        name: '_rels/.rels',
        data: Buffer.from(
          '<Relationships>' +
            '<Relationship Id="rId1" Type="x" Target="word/document.xml"/>' +
            '</Relationships>'
        ),
      },
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:document><w:body><w:p/></w:body></w:document>'),
      },
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:document><w:body><w:p/></w:body></w:document>'),
      },
      {
        name: 'word/_rels/document.xml.rels',
        data: Buffer.from(
          '<Relationships>' +
            '<Relationship Id="rId1" Type="x" Target="missing-target.xml"/>' +
            '</Relationships>'
        ),
      },
    ]);
    const result = validateOoxmlBuffer(docx, { format: 'docx' });
    expect(result.valid).toBe(false);
    const codes = new Set(result.issues.map((i) => i.code));
    expect(codes.has('ZIP_DUPLICATE_ENTRY')).toBe(true);
    expect(codes.has('RELS_TARGET_MISSING')).toBe(true);
    expect(codes.has('CONTENT_TYPE_PART_MISSING')).toBe(true);
    // fixture 未写 CRC ⇒ 同时能报出 CRC 不一致（校验器不静默）
    expect(codes.has('ZIP_CRC_MISMATCH')).toBe(true);
  });

  it('主部件内容类型不匹配 ⇒ MAIN_CONTENT_TYPE_MISMATCH', () => {
    const zip = buildZip([
      {
        name: '[Content_Types].xml',
        data: Buffer.from(
          '<Types>' +
            '<Override PartName="/word/document.xml" ContentType="application/xml"/>' +
            '</Types>'
        ),
      },
      {
        name: 'word/document.xml',
        data: Buffer.from('<w:document><w:body/></w:document>'),
      },
    ]);
    const result = validateOoxmlBuffer(zip, { format: 'docx' });
    expect(result.valid).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain(
      'MAIN_CONTENT_TYPE_MISMATCH'
    );
  });
});
