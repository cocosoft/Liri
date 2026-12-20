// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 统一文档读取服务（2026-12-18，T-02）
 *
 * 覆盖：
 * - `detectDocumentFormat`：六格式 + 扩展名与内容不符（改名文件以内容为准）；
 * - `getDocumentReadiness`：ready / 模拟缺失依赖 → missing-dep / 无处理器 → unsupported；
 * - `extractDocument`：docx / xlsx / pptx / ofd 合成夹具成功，docx/xlsx 产出 markdown；
 * - 失败为结构化 `DocumentReadError`（不支持 / 缺依赖 / 损坏）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as XLSX from 'xlsx';

import {
  DocumentReadError,
  detectDocumentFormat,
  extractDocument,
  getDocumentHandler,
  getDocumentReadiness,
  legacyOfficeConvertTarget,
} from '@openliri/infra/media/doc/documentReadService';
import { resolveOfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';
import {
  classifyZipEntries,
  detectDocFormat,
} from '@openliri/infra/media/doc/formatDetect';
import { buildZip } from '../fixtures/zipBuilder';

const CT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>供电局管理体系</w:t></w:r></w:p></w:body>
</w:document>`;

function buildDocx(): Buffer {
  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(CT) },
    { name: '_rels/.rels', data: Buffer.from(RELS) },
    { name: 'word/document.xml', data: Buffer.from(DOCUMENT) },
  ]);
}

function buildPptx(): Buffer {
  return buildZip([
    {
      name: 'ppt/slides/slide1.xml',
      data: Buffer.from(
        '<p:sld><a:p><a:r><a:t>第一页</a:t></a:r></a:p></p:sld>'
      ),
    },
  ]);
}

function buildOfd(): Buffer {
  return buildZip([
    {
      name: 'Doc_0/Pages/Page_0/Content.xml',
      data: Buffer.from(
        '<ofd:Page><ofd:Content><ofd:TextCode>版式页文本</ofd:TextCode></ofd:Content></ofd:Page>'
      ),
    },
  ]);
}

function buildXlsx(): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['期刊', '风险'],
      ['奥秘', '高'],
    ]),
    'Sheet1'
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('formatDetect · 纯函数', () => {
  it('魔数优先：.docx 内容是 PDF ⇒ pdf', () => {
    expect(detectDocFormat('.docx', Buffer.from('%PDF-1.7'))).toEqual({
      format: 'pdf',
      container: 'pdf',
    });
  });

  it('ZIP 容器按条目定真身', () => {
    expect(classifyZipEntries(['word/document.xml']).format).toBe('docx');
    expect(classifyZipEntries(['ppt/slides/slide1.xml']).format).toBe('pptx');
    expect(classifyZipEntries(['xl/workbook.xml']).format).toBe('xlsx');
    expect(classifyZipEntries(['Doc_0/Pages/Page_0/Content.xml']).format).toBe(
      'ofd'
    );
    expect(classifyZipEntries(['assets/logo.bin']).format).toBe('unrecognized');
  });
});

describe('getDocumentReadiness · 就绪探测', () => {
  it('pptx / ofd 无外部依赖 ⇒ ready；无处理器 ⇒ unsupported', () => {
    expect(getDocumentReadiness('pptx')).toBe('ready');
    expect(getDocumentReadiness('ofd')).toBe('ready');
    expect(getDocumentReadiness('wps')).toEqual({
      reason: 'unsupported',
      detail: '不支持读取 wps 格式',
    });
  });

  it('模拟依赖缺失 ⇒ missing-dep（且不引导 npm install）', () => {
    const readiness = getDocumentReadiness('docx', () => false);
    expect(readiness).not.toBe('ready');
    if (readiness !== 'ready') {
      expect(readiness.reason).toBe('missing-dep');
      expect(readiness.detail).toContain('mammoth');
      expect(readiness.detail).not.toContain('npm install');
    }
  });

  it('处理器能力位覆盖 pages / notes', () => {
    expect(getDocumentHandler('pptx')?.capabilities).toEqual({
      textLayer: true,
      pages: true,
      notes: true,
      markdown: true,
    });
    expect(getDocumentHandler('pdf')?.capabilities.pages).toBe(true);
  });
});

describe('detectDocumentFormat / extractDocument · 真实夹具', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-read-service-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('改名 .bin 的 pptx 仍按内容识别为 pptx', async () => {
    const path = join(dir, 'renamed.bin');
    writeFileSync(path, buildPptx());
    const detection = await detectDocumentFormat(path);
    expect(detection).toEqual({ format: 'pptx', container: 'ooxml' });
  });

  it('docx 抽取产出 text 与 markdown', async () => {
    const path = join(dir, 'a.docx');
    writeFileSync(path, buildDocx());
    const doc = await extractDocument(path);
    expect(doc.text).toContain('供电局管理体系');
    expect(doc.markdown).toContain('供电局管理体系');
  });

  it('xlsx 抽取产出 Markdown 表格', async () => {
    const path = join(dir, 'a.xlsx');
    writeFileSync(path, buildXlsx());
    const doc = await extractDocument(path);
    expect(doc.markdown).toContain('| 期刊 | 风险 |');
    expect(doc.markdown).toContain('| 奥秘 | 高 |');
  });

  it('pptx / ofd 抽取产出逐页文本', async () => {
    const pptxPath = join(dir, 'a.pptx');
    writeFileSync(pptxPath, buildPptx());
    const pptx = await extractDocument(pptxPath);
    expect(pptx.pagesText).toEqual(['第一页']);

    const ofdPath = join(dir, 'a.ofd');
    writeFileSync(ofdPath, buildOfd());
    const ofd = await extractDocument(ofdPath);
    expect(ofd.pagesText).toEqual(['版式页文本']);
  });

  it('不支持的格式 / 缺依赖 / 损坏容器均抛结构化 DocumentReadError', async () => {
    const wpsPath = join(dir, 'a.wps');
    writeFileSync(wpsPath, Buffer.from('not a doc'));
    await expect(extractDocument(wpsPath)).rejects.toMatchObject({
      code: 'DOC_UNSUPPORTED_FORMAT',
    });

    const docxPath = join(dir, 'b.docx');
    writeFileSync(docxPath, buildDocx());
    await expect(
      extractDocument(docxPath, { probe: () => false })
    ).rejects.toMatchObject({ code: 'DOC_MISSING_DEPENDENCY' });

    const brokenPath = join(dir, 'broken.pptx');
    writeFileSync(
      brokenPath,
      buildZip([{ name: 'a.txt', data: Buffer.from('x') }])
    );
    let caught: unknown;
    try {
      await extractDocument(brokenPath);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentReadError);
    expect((caught as DocumentReadError).code).toBe('DOC_CORRUPT');
  });

  it('Office 加密容器（OLE 魔数的 .docx）⇒ DOC_ENCRYPTED（不按缺依赖/损坏误导）', async () => {
    const encPath = join(dir, 'encrypted.docx');
    writeFileSync(
      encPath,
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
    );
    let caught: unknown;
    try {
      await extractDocument(encPath);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentReadError);
    expect((caught as DocumentReadError).code).toBe('DOC_ENCRYPTED');
  });

  it('旧格式映射纯函数：doc/odt→docx、ppt/odp→pptx、ods→xlsx；wps 不在范围', () => {
    expect(legacyOfficeConvertTarget('.doc')).toBe('docx');
    expect(legacyOfficeConvertTarget('a.odt')).toBe('docx');
    expect(legacyOfficeConvertTarget('.ppt')).toBe('pptx');
    expect(legacyOfficeConvertTarget('a.odp')).toBe('pptx');
    expect(legacyOfficeConvertTarget('.ods')).toBe('xlsx');
    expect(legacyOfficeConvertTarget('.wps')).toBeNull();
    expect(legacyOfficeConvertTarget('.xls')).toBeNull();
  });

  it('旧格式 .doc：Kit 可用时转换后抽取（保留原 path/ext）；缺 Kit 给可行动提示', async () => {
    const legacy = join(dir, 'old.doc');
    writeFileSync(
      legacy,
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
    );
    if (resolveOfficeKitCli() === null) {
      let caught: unknown;
      try {
        await extractDocument(legacy);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(DocumentReadError);
      expect((caught as DocumentReadError).code).toBe('DOC_UNSUPPORTED_FORMAT');
      expect(String((caught as Error).message)).toContain('LibreOffice Kit');
      expect(String((caught as Error).message)).toContain('.docx');
    }

    const modern = join(dir, 'modern.docx');
    writeFileSync(modern, buildDocx());
    const fakeCli = join(dir, 'fake-kit-cli.js');
    writeFileSync(
      fakeCli,
      [
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        'const v = (f) => args[args.indexOf(f) + 1];',
        "if (args[0] === 'convert') {",
        "  fs.copyFileSync(process.env.LIRI_FAKE_KIT_SRC, v('--output'));",
        "  process.stdout.write(JSON.stringify({ backend: 'native', missingFonts: [] }));",
        '}',
      ].join('\n')
    );
    const prev = {
      cli: process.env.LIRI_LIBREOFFICE_KIT_CLI,
      runtime: process.env.LIRI_LIBREOFFICE_KIT_RUNTIME,
      src: process.env.LIRI_FAKE_KIT_SRC,
    };
    process.env.LIRI_LIBREOFFICE_KIT_CLI = fakeCli;
    process.env.LIRI_LIBREOFFICE_KIT_RUNTIME = process.execPath;
    process.env.LIRI_FAKE_KIT_SRC = modern;
    try {
      const doc = await extractDocument(legacy);
      expect(doc.text).toContain('供电局管理体系');
      expect(doc.path).toBe(legacy);
      expect(doc.ext).toBe('.doc');
    } finally {
      if (prev.cli === undefined) delete process.env.LIRI_LIBREOFFICE_KIT_CLI;
      else process.env.LIRI_LIBREOFFICE_KIT_CLI = prev.cli;
      if (prev.runtime === undefined)
        delete process.env.LIRI_LIBREOFFICE_KIT_RUNTIME;
      else process.env.LIRI_LIBREOFFICE_KIT_RUNTIME = prev.runtime;
      if (prev.src === undefined) delete process.env.LIRI_FAKE_KIT_SRC;
      else process.env.LIRI_FAKE_KIT_SRC = prev.src;
    }
  });
});
