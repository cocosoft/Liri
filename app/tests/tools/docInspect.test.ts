// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `doc_inspect` 单测（2026-12-13，方案 §8 第 5 步）
 *
 * 覆盖方案 §4 的验收点：
 * - **六格式路由**：`detectDocFormat`（魔数优先）+ `classifyZipEntries`（容器条目定真身）；
 * - **`textCoverage` 判定**与 `needsOcrPages`（合成 PPTX / OFD 端到端）；
 * - **`recommend` 与引擎可用性组合**（纯函数）；
 * - 失败分支可行动（不支持的扩展名指向 `file_read`，缺失文件归因 `not_found`）。
 *
 * 合成 zip 由 `app/tests/fixtures/zipBuilder.ts` 现场拼，仓库内不提交二进制样本。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  classifyZipEntries,
  createDocInspectTool,
  detectDocFormat,
  recommendDocChannel,
} from '@openliri/tool-media';
import type { DocEngines } from '@openliri/tool-media';
import { buildZip } from '../fixtures/zipBuilder';

const NO_ENGINES: DocEngines = {
  textLayer: false,
  localOcr: false,
  vision: false,
};

/** 伪装成工具上下文（本工具只读，不消费 context） */
const CTX = {} as unknown as ToolUseContext;

describe('doc_inspect · 格式识别（魔数优先）', () => {
  it('扩展名是 .docx 但内容是 PDF ⇒ 判 pdf', () => {
    expect(detectDocFormat('.docx', Buffer.from('%PDF-1.7'))).toEqual({
      format: 'pdf',
      container: 'pdf',
    });
  });

  it('.xls 是 OLE，但 SheetJS 可读 ⇒ 判 xlsx + container=binary', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(detectDocFormat('.xls', ole)).toEqual({
      format: 'xlsx',
      container: 'binary',
    });
  });

  it('.wps 是 WPS 自有二进制 ⇒ 判 wps + binary（转格式后再读）', () => {
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(detectDocFormat('.wps', ole)).toEqual({
      format: 'wps',
      container: 'binary',
    });
  });

  it('未知扩展名 + ZIP 魔数 ⇒ unrecognized/ooxml（交给容器条目再判）', () => {
    expect(
      detectDocFormat('.bin', Buffer.from([0x50, 0x4b, 0x03, 0x04]))
    ).toEqual({ format: 'unrecognized', container: 'ooxml' });
  });

  it('头部为空（0 字节文件）时只按扩展名给结论', () => {
    expect(detectDocFormat('.pptx', Buffer.alloc(0))).toEqual({
      format: 'pptx',
      container: 'ooxml',
    });
    expect(detectDocFormat('.txt', Buffer.alloc(0))).toEqual({
      format: 'unrecognized',
      container: 'binary',
    });
  });
});

describe('doc_inspect · 容器条目判真身', () => {
  it('PPTX / OFD / DOCX / XLSX 各按关键条目识别', () => {
    expect(classifyZipEntries(['ppt/slides/slide1.xml'])).toEqual({
      format: 'pptx',
      container: 'ooxml',
    });
    expect(classifyZipEntries(['Doc_0/Pages/Page_0/Content.xml'])).toEqual({
      format: 'ofd',
      container: 'ofd',
    });
    expect(classifyZipEntries(['word/document.xml'])).toEqual({
      format: 'docx',
      container: 'ooxml',
    });
    expect(classifyZipEntries(['xl/workbook.xml'])).toEqual({
      format: 'xlsx',
      container: 'ooxml',
    });
  });

  it('是 zip 但不是已知文档 ⇒ unrecognized/ooxml（不猜）', () => {
    expect(classifyZipEntries(['assets/logo.bin'])).toEqual({
      format: 'unrecognized',
      container: 'ooxml',
    });
  });
});

describe('doc_inspect · 建议通道（recommend 与引擎组合）', () => {
  it('文本层完整 ⇒ text', () => {
    expect(
      recommendDocChannel({
        format: 'docx',
        textCoverage: 'full',
        engines: { ...NO_ENGINES, textLayer: true },
      })
    ).toBe('text');
  });

  it('无文本层抽取器的 WPS ⇒ convert-first', () => {
    expect(
      recommendDocChannel({
        format: 'wps',
        textCoverage: 'none',
        engines: NO_ENGINES,
      })
    ).toBe('convert-first');
  });

  it('PPTX 存在无文本页 ⇒ convert-first（进程内无渲染器）', () => {
    expect(
      recommendDocChannel({
        format: 'pptx',
        textCoverage: 'partial',
        engines: { ...NO_ENGINES, textLayer: true },
      })
    ).toBe('convert-first');
  });

  it('PDF 局部稀疏 + 本机 OCR 可达 ⇒ ocr', () => {
    expect(
      recommendDocChannel({
        format: 'pdf',
        textCoverage: 'partial',
        engines: { textLayer: true, localOcr: true, vision: false },
      })
    ).toBe('ocr');
  });

  it('PDF 局部稀疏 + 本机 OCR 不可达 + 有视觉模型 ⇒ vision', () => {
    expect(
      recommendDocChannel({
        format: 'pdf',
        textCoverage: 'partial',
        engines: { textLayer: true, localOcr: false, vision: true },
      })
    ).toBe('vision');
  });

  it('PDF 局部稀疏 + 两个识别通道都不可用 ⇒ 仍报 ocr（可用性由 engines 体现）', () => {
    expect(
      recommendDocChannel({
        format: 'pdf',
        textCoverage: 'partial',
        engines: { textLayer: true, localOcr: false, vision: false },
      })
    ).toBe('ocr');
  });

  it('PDF 整本无文本层（纯扫描）⇒ render+ocr', () => {
    expect(
      recommendDocChannel({
        format: 'pdf',
        textCoverage: 'none',
        engines: { textLayer: true, localOcr: true, vision: true },
      })
    ).toBe('render+ocr');
  });
});

describe('doc_inspect · 工具契约', () => {
  it('只读 / 非破坏性 / 必填 filePath', () => {
    const tool = createDocInspectTool();
    expect(tool.name).toBe('doc_inspect');
    expect(tool.isReadOnly?.()).toBe(true);
    expect(tool.isDestructive?.()).toBe(false);
    expect(tool.params.find((p) => p.name === 'filePath')?.required).toBe(true);
    expect(tool.outputJsonSchema).toBeDefined();
  });
});

describe('doc_inspect · 端到端（合成容器）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-inspect-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('PPTX：2 页、第 2 页无文本 ⇒ partial + needsOcrPages=[2] + convert-first', async () => {
    const path = join(dir, 'deck.pptx');
    writeFileSync(
      path,
      buildZip([
        {
          name: 'ppt/slides/slide1.xml',
          data: Buffer.from('<a:p><a:t>第一页正文</a:t></a:p>'),
        },
        {
          name: 'ppt/slides/slide2.xml',
          data: Buffer.from('<a:p><a:pPr/></a:p>'),
        },
        { name: 'ppt/media/image1.png', data: Buffer.from('fake') },
      ])
    );

    const result = await createDocInspectTool().execute(
      { filePath: path },
      CTX
    );
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      format: 'pptx',
      container: 'ooxml',
      pages: 2,
      textCoverage: 'partial',
      needsOcrPages: [2],
      images: 1,
      recommend: 'convert-first',
    });
    expect(result.content).toContain('file_convert');
  });

  it('OFD：第 2 页只有图片 ⇒ partial + needsOcrPages=[2]，图片数取 Res 目录', async () => {
    const path = join(dir, 'scan.ofd');
    const page = (inner: string) =>
      Buffer.from(`<ofd:Page><ofd:Content>${inner}</ofd:Content></ofd:Page>`);
    writeFileSync(
      path,
      buildZip([
        {
          name: 'Doc_0/Pages/Page_0/Content.xml',
          data: page('<ofd:TextCode>第一页</ofd:TextCode>'),
        },
        {
          name: 'Doc_0/Pages/Page_1/Content.xml',
          data: page('<ofd:ImageObject/>'),
        },
        { name: 'Doc_0/Res/image_0.png', data: Buffer.from('fake') },
      ])
    );

    const result = await createDocInspectTool().execute(
      { filePath: path },
      CTX
    );
    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      format: 'ofd',
      container: 'ofd',
      pages: 2,
      textCoverage: 'partial',
      needsOcrPages: [2],
      images: 1,
      recommend: 'convert-first',
    });
  });

  it('不支持的扩展名 ⇒ 失败并指向 file_read（可行动）', async () => {
    const path = join(dir, 'notes.txt');
    writeFileSync(path, '纯文本');

    const result = await createDocInspectTool().execute(
      { filePath: path },
      CTX
    );
    expect(result.status).toBe('failure');
    expect(result.metadata).toMatchObject({
      errorCode: 'MEDIA_FORMAT_UNSUPPORTED',
    });
    expect(String(result.error)).toContain('file_read');
  });

  it('文件不存在 ⇒ not_found 归因', async () => {
    const result = await createDocInspectTool().execute(
      { filePath: join(dir, 'missing.docx') },
      CTX
    );
    expect(result.status).toBe('failure');
    expect(result.failureKind).toBe('not_found');
  });
});
