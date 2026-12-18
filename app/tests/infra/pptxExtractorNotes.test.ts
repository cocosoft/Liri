// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PPTX 抽取器 · 演讲者备注与放映顺序（2026-12-18，T-04 / D-05）
 *
 * 真机会话附件含 15 页备注（核心汇报讲稿），旧 PptxExtractor 明确不含 notesSlides，
 * 旧 PptxConverter 也不含 ⇒ 模型只能写 python-pptx 脚本提取备注。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PptxExtractor,
  extractNotesText,
} from '@openliri/infra/media/doc/PptxExtractor';
import { buildZip } from '../fixtures/zipBuilder';

function buildOrderedPptx(): Buffer {
  return buildZip([
    {
      name: 'ppt/presentation.xml',
      data: Buffer.from(
        '<p:presentation><p:sldIdLst>' +
          '<p:sldId id="256" r:id="rId2"/>' +
          '<p:sldId id="257" r:id="rId1"/>' +
          '</p:sldIdLst></p:presentation>'
      ),
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: Buffer.from(
        '<Relationships>' +
          '<Relationship Id="rId1" Target="slides/slide1.xml"/>' +
          '<Relationship Id="rId2" Target="slides/slide2.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/slides/slide1.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>物理第 1 张（放映第 2）</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>物理第 2 张（放映第 1）</a:t></a:r></a:p></p:sld>'
      ),
    },
    {
      name: 'ppt/slides/_rels/slide2.xml.rels',
      data: Buffer.from(
        '<Relationships>' +
          '<Relationship Id="rId2" Target="../notesSlides/notesSlide2.xml"/>' +
          '</Relationships>'
      ),
    },
    {
      name: 'ppt/notesSlides/notesSlide2.xml',
      data: Buffer.from(
        '<p:notes>' +
          '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>' +
          '<p:txBody><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>' +
          '<p:sp><p:txBody><a:p><a:r><a:t>放映首页讲稿</a:t></a:r></a:p></p:txBody></p:sp>' +
          '</p:notes>'
      ),
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: Buffer.from(
        '<p:notes><a:p><a:r><a:t>无 rels 的按编号回退备注</a:t></a:r></a:p></p:notes>'
      ),
    },
  ]);
}

describe('PptxExtractor · 备注与顺序', () => {
  let dir = '';
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pptx-extractor-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('按 presentation.xml 的 sldIdLst 顺序输出，并带上备注（剔除页码占位符）', async () => {
    const path = join(dir, 'ordered.pptx');
    writeFileSync(path, buildOrderedPptx());

    const doc = await new PptxExtractor().extract(path);
    expect(doc.pagesText).toEqual([
      '物理第 2 张（放映第 1）',
      '物理第 1 张（放映第 2）',
    ]);
    expect(doc.notes).toEqual(['放映首页讲稿', '无 rels 的按编号回退备注']);
    expect(doc.markdown).toContain('## 幻灯片 1\n\n物理第 2 张（放映第 1）');
    expect(doc.markdown).toContain('【备注】\n放映首页讲稿');
    expect(doc.markdown).not.toContain('【备注】\n1\n');
  });

  it('extractNotesText 剔除 sldNum 形状', () => {
    const xml =
      '<p:notes>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>' +
      '<p:txBody><a:p><a:r><a:t>12</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:txBody><a:p><a:r><a:t>讲稿正文</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:notes>';
    expect(extractNotesText(xml)).toBe('讲稿正文');
  });
});
