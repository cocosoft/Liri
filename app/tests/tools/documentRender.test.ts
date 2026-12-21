// Copyright (c) 2026 190615273@qq.com

/**
 * T-11 Phase A（2026-12-18）：文档页面渲染服务 / document_render 工具 / doc_inspect render 就绪
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import {
  DocumentRenderError,
  getRenderReadiness,
  renderDocument,
  resetRenderReadinessCache,
  resetRenderResultCache,
  type RenderReadinessProbe,
} from '@openliri/infra/media/doc/renderService';
import {
  convertOfficeToPdf,
  findExecutableInPath,
  resolveSofficePath,
} from '@openliri/infra/media/doc/officeRenderAdapter';
import {
  createDocInspectTool,
  createDocumentRenderTool,
} from '@openliri/tool-media';
import { MediaErrorCode } from '@openliri/tool-media/MediaErrorCodes';
import { resolveToolResultImagesRoot } from '@openliri/infra/media/toolResultImages';
import type { OfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';
import * as XLSX from 'xlsx';
import { buildZip } from '../fixtures/zipBuilder';

const CTX = {} as unknown as ToolUseContext;

/** 生成最小合法多页 PDF（默认带矩形内容流；可传空内容流构造空白页），供真实 PDF 渲染链路测试 */
function buildMinimalPdf(
  pageCount: number,
  streamContent = '0 0 1 rg 20 20 100 100 re f'
): Buffer {
  const bodies: Record<number, string> = {};
  const pageIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    bodies[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${contentId} 0 R >>`;
    const stream = streamContent;
    bodies[contentId] =
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  bodies[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  bodies[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  const totalObjs = 2 + pageCount * 2;
  let pdf = '%PDF-1.4\n';
  const offsets = new Array<number>(totalObjs + 1).fill(0);
  for (let n = 1; n <= totalObjs; n++) {
    offsets[n] = pdf.length;
    pdf += `${n} 0 obj\n${bodies[n]}\nendobj\n`;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= totalObjs; n++) {
    pdf += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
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

function expectRenderError(err: unknown, code: string): DocumentRenderError {
  expect(err).toBeInstanceOf(DocumentRenderError);
  expect((err as DocumentRenderError).code).toBe(code);
  return err as DocumentRenderError;
}

describe('renderService · 就绪探测（可注入 probe）', () => {
  const readyProbe = (
    over: Partial<RenderReadinessProbe>
  ): RenderReadinessProbe => ({
    hasPdftoppm: () => true,
    hasPdfJsCanvas: () => true,
    resolveSofficePath: () => '/fake/soffice',
    ...over,
  });

  it('PDF：pdftoppm 优先，回退 pdfjs，皆无则 missing-backend + hint', () => {
    expect(getRenderReadiness('pdf', readyProbe({}))).toEqual({
      ready: true,
      renderer: 'pdftoppm',
    });
    expect(
      getRenderReadiness('pdf', readyProbe({ hasPdftoppm: () => false }))
    ).toEqual({ ready: true, renderer: 'pdfjs' });
    const none = getRenderReadiness(
      'pdf',
      readyProbe({ hasPdftoppm: () => false, hasPdfJsCanvas: () => false })
    );
    expect(none.ready).toBe(false);
    if (!none.ready) {
      expect(none.reason).toBe('missing-backend');
      expect(none.hint).toContain('media_pdf_extract');
    }
  });

  it('Office：缺 LibreOffice 报 missing-backend，有则 libreoffice+PDF 后端', () => {
    const missing = getRenderReadiness(
      'pptx',
      readyProbe({ resolveSofficePath: () => null })
    );
    expect(missing.ready).toBe(false);
    if (!missing.ready) {
      expect(missing.reason).toBe('missing-backend');
      expect(missing.detail).toContain('LibreOffice');
      expect(missing.hint).toContain('doc_inspect');
    }
    expect(
      getRenderReadiness('docx', readyProbe({ hasPdftoppm: () => false }))
    ).toEqual({ ready: true, renderer: 'libreoffice+pdfjs' });
  });

  it('docx：无 LibreOffice 但 Word COM 可用 ⇒ word-com + PDF 后端；pptx 不走 Word COM', () => {
    const wordDocx = getRenderReadiness(
      'docx',
      readyProbe({
        resolveSofficePath: () => null,
        resolveKitCli: () => null,
        hasWordCom: () => true,
      })
    );
    expect(wordDocx).toEqual({ ready: true, renderer: 'word-com+pdftoppm' });
    const wordPptx = getRenderReadiness(
      'pptx',
      readyProbe({
        resolveSofficePath: () => null,
        resolveKitCli: () => null,
        hasWordCom: () => true,
      })
    );
    expect(wordPptx.ready).toBe(false);
  });

  it('不支持的格式（ofd/wps）报 unsupported', () => {
    const res = getRenderReadiness('ofd', readyProbe({}));
    expect(res.ready).toBe(false);
    if (!res.ready) {
      expect(res.reason).toBe('unsupported');
      expect(res.hint).toContain('doc_inspect');
    }
  });
});

describe('officeRenderAdapter · 可注入 runner（不真启动 LibreOffice）', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-render-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('参数为数组且无 shell；隔离 profile；输出落在 temp 并可 cleanup', async () => {
    const input = join(dir, 'a.pptx');
    writeFileSync(input, buildPptx());
    const fakeSoffice = join(dir, 'soffice');
    writeFileSync(fakeSoffice, '');
    let captured: {
      command: string;
      args: string[];
      timeoutMs: number;
    } | null = null;
    const res = await convertOfficeToPdf(input, {
      sofficePath: fakeSoffice,
      timeoutMs: 1234,
      runner: async (command, args, timeoutMs) => {
        captured = { command, args, timeoutMs };
        const outdir = args[args.indexOf('--outdir') + 1]!;
        writeFileSync(join(outdir, 'a.pdf'), buildMinimalPdf(1));
        return { code: 0, stderr: '' };
      },
    });
    expect(captured).not.toBeNull();
    expect(captured!.command).toBe(fakeSoffice);
    expect(Array.isArray(captured!.args)).toBe(true);
    expect(captured!.args).toContain('--headless');
    expect(captured!.args).toContain('--convert-to');
    expect(captured!.args).toContain('pdf');
    expect(
      captured!.args.some((a) => a.startsWith('-env:UserInstallation=file://'))
    ).toBe(true);
    expect(captured!.timeoutMs).toBe(1234);
    expect(existsSync(res.pdfPath)).toBe(true);
    const workDir = res.workDir;
    expect(existsSync(workDir)).toBe(true);
    res.cleanup();
    expect(existsSync(workDir)).toBe(false);
  });

  it('soffice 缺失 ⇒ RENDER_BACKEND_UNAVAILABLE', async () => {
    const input = join(dir, 'b.pptx');
    writeFileSync(input, buildPptx());
    try {
      await convertOfficeToPdf(input, { sofficePath: join(dir, 'nope') });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_BACKEND_UNAVAILABLE');
    }
  });

  it('加密失败归因 RENDER_ENCRYPTED；超时归因 RENDER_TIMEOUT', async () => {
    const input = join(dir, 'c.pptx');
    writeFileSync(input, buildPptx());
    const fakeSoffice = join(dir, 'soffice2');
    writeFileSync(fakeSoffice, '');
    try {
      await convertOfficeToPdf(input, {
        sofficePath: fakeSoffice,
        runner: async () => ({
          code: 1,
          stderr: 'document is password protected',
        }),
      });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_ENCRYPTED');
    }
    try {
      await convertOfficeToPdf(input, {
        sofficePath: fakeSoffice,
        runner: async () => {
          throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
        },
      });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_TIMEOUT');
    }
  });

  it('可执行发现：PATH 命中 / 平台候选', () => {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const exeName = process.platform === 'win32' ? 'soffice.exe' : 'soffice';
    writeFileSync(join(binDir, exeName), '');
    const expected = join(binDir, exeName);
    expect(
      findExecutableInPath('soffice', { PATH: binDir }, process.platform)
    ).toBe(expected);
    expect(resolveSofficePath({ PATH: binDir }, process.platform)).toBe(
      expected
    );
  });
});

describe('renderDocument · PDF 真实渲染链路与配额', () => {
  let dir = '';
  let pdfPath = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-render-'));
    pdfPath = join(dir, 'sample.pdf');
    writeFileSync(pdfPath, buildMinimalPdf(3));
    resetRenderReadinessCache();
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('PDF 按 pageRange 渲染并返回字节/路径（环境无 PDF 后端则如实报不可用）', async () => {
    const readiness = getRenderReadiness('pdf');
    if (!readiness.ready) {
      try {
        await renderDocument(pdfPath, { pageRange: '1' });
        throw new Error('should have thrown');
      } catch (err) {
        expectRenderError(err, 'RENDER_BACKEND_UNAVAILABLE');
      }
      return;
    }
    const res = await renderDocument(pdfPath, {
      pageRange: '1-2',
      dpi: 72,
      format: 'jpeg',
    });
    expect(res.format).toBe('pdf');
    expect(res.totalPages).toBe(3);
    expect(res.pageCount).toBe(2);
    expect(res.pages.map((p) => p.page)).toEqual([1, 2]);
    for (const page of res.pages) {
      expect(existsSync(page.imagePath)).toBe(true);
      expect(page.bytes).toBeGreaterThan(0);
    }
    expect(res.totalBytes).toBe(res.pages.reduce((sum, p) => sum + p.bytes, 0));
  });

  it('OFF-21 渲染结果 LRU 缓存：同输入命中复用页图；页图消失后自动失效重渲染', async () => {
    const readiness = getRenderReadiness('pdf');
    if (!readiness.ready) return;
    resetRenderResultCache();
    const cachedPdf = join(dir, 'cache.pdf');
    writeFileSync(cachedPdf, buildMinimalPdf(1));

    const first = await renderDocument(cachedPdf, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    const second = await renderDocument(cachedPdf, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    expect(second.pages[0]?.imagePath).toBe(first.pages[0]?.imagePath);

    rmSync(first.pages[0]!.imagePath, { force: true });
    const third = await renderDocument(cachedPdf, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    expect(third.pages[0]?.imagePath).not.toBe(first.pages[0]?.imagePath);
    expect(existsSync(third.pages[0]!.imagePath)).toBe(true);
  });

  it('OFF-21 空白/透明页：blank=true 且 document_render 明确告警，不当作有效预览', async () => {
    const readiness = getRenderReadiness('pdf');
    if (!readiness.ready) return;
    const blankPdf = join(dir, 'blank.pdf');
    writeFileSync(blankPdf, buildMinimalPdf(1, ''));

    const rendered = await renderDocument(blankPdf, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    expect(rendered.pages[0]?.blank).toBe(true);

    const tool = createDocumentRenderTool();
    const toolRes = await tool.execute(
      { file_path: blankPdf, pageRange: '1', dpi: 72, format: 'png' },
      CTX
    );
    expect((toolRes.data as { blankPages?: number[] }).blankPages).toEqual([1]);
    expect(toolRes.output).toContain('空白/透明');
  });

  it('参数/页码/页数上限/缺失/格式不支持均结构化失败', async () => {
    try {
      await renderDocument(pdfPath, { dpi: 999 });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_INVALID_ARGUMENT');
    }
    try {
      await renderDocument(pdfPath, { pageRange: '1-2', maxPages: 1 });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_OUTPUT_TOO_LARGE');
    }
    try {
      await renderDocument(pdfPath, { pageRange: 'abc' });
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_PAGE_RANGE_INVALID');
    }
    try {
      await renderDocument(join(dir, 'missing.pdf'));
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_FILE_NOT_FOUND');
    }
    const txt = join(dir, 'note.txt');
    writeFileSync(txt, 'plain text');
    try {
      await renderDocument(txt);
      throw new Error('should have thrown');
    } catch (err) {
      expectRenderError(err, 'RENDER_UNSUPPORTED_FORMAT');
    }
  });
});

describe('document_render · 工具契约与失败归因', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-render-tool-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('工具契约：只读 / 必填 file_path / 别名与 schema', () => {
    const tool = createDocumentRenderTool();
    expect(tool.name).toBe('document_render');
    expect(tool.isReadOnly?.()).toBe(true);
    expect(tool.isDestructive?.()).toBe(false);
    expect(tool.getInfo().aliases).toContain('doc_render');
    expect(tool.params.find((p) => p.name === 'file_path')?.required).toBe(
      true
    );
    expect(tool.outputJsonSchema).toBeDefined();
  });

  it('缺参数 / 路径越权 / 不支持的格式均结构化失败', async () => {
    const tool = createDocumentRenderTool();
    const missing = await tool.execute({}, CTX);
    expect(missing.status).toBe('failure');
    expect(missing.metadata?.errorCode).toBe(MediaErrorCode.FILE_NOT_FOUND);
    expect(missing.failureKind).toBe('not_found');

    const traversal = await tool.execute(
      { file_path: 'C:\\Windows\\System32\\drivers\\etc\\hosts' },
      CTX
    );
    expect(traversal.status).toBe('failure');
    expect(traversal.metadata?.errorCode).toBe(MediaErrorCode.PATH_INSECURE);

    const txt = join(dir, 'note.txt');
    writeFileSync(txt, 'plain text');
    const unsupported = await tool.execute({ file_path: txt }, CTX);
    expect(unsupported.status).toBe('failure');
    expect(unsupported.metadata?.errorCode).toBe(
      MediaErrorCode.FORMAT_UNSUPPORTED
    );
    expect(typeof unsupported.metadata?.hint).toBe('string');
  });

  it('PDF 成功：data 含 imagePath 与可照抄的 image_analysis 提示', async () => {
    const readiness = getRenderReadiness('pdf');
    if (!readiness.ready) return;
    const pdfPath = join(dir, 'tool.pdf');
    writeFileSync(pdfPath, buildMinimalPdf(2));
    const result = await createDocumentRenderTool().execute(
      { file_path: pdfPath, pageRange: '1', dpi: 72 },
      CTX
    );
    expect(result.status).toBe('success');
    const data = result.data as {
      success: boolean;
      pages: Array<{ imagePath: string }>;
      nextCallHint: string;
    };
    expect(data.success).toBe(true);
    expect(data.pages.length).toBe(1);
    expect(existsSync(data.pages[0]!.imagePath)).toBe(true);
    expect(data.nextCallHint).toContain('image_analysis(inputPath=');
    expect(result.content).toContain('image_analysis');
    expect(result.metadata?.renderer).toBe(readiness.renderer);
  });

  it('T-11 Phase B2：attachToContext 默认 false 不带图片；true 持久化到受管媒体目录', async () => {
    const readiness = getRenderReadiness('pdf');
    if (!readiness.ready) return;
    const pdfPath = join(dir, 'tool-b1.pdf');
    writeFileSync(pdfPath, buildMinimalPdf(1));
    const tool = createDocumentRenderTool();
    const sessionId = `b2-doc-render-test-${process.pid}`;
    const ctx = { sessionId } as unknown as ToolUseContext;

    const off = await tool.execute(
      { file_path: pdfPath, pageRange: '1', dpi: 72 },
      ctx
    );
    expect(off.status).toBe('success');
    expect(off.images).toBeUndefined();
    expect(off.content).not.toContain('已附');

    const on = await tool.execute(
      {
        file_path: pdfPath,
        pageRange: '1',
        dpi: 72,
        format: 'png',
        attachToContext: true,
      },
      ctx
    );
    expect(on.status).toBe('success');
    expect(on.images).toHaveLength(1);
    const imagePath = on.images![0]!.path;
    expect(imagePath).toBe(
      (on.data as { pages: Array<{ imagePath: string }> }).pages[0]!.imagePath
    );
    // B2：持久化到 media/images/tool-results/<sessionId>/...（temp 清理后仍可读）
    expect(imagePath.startsWith(resolveToolResultImagesRoot())).toBe(true);
    expect(imagePath).toContain(sessionId);
    expect(existsSync(imagePath)).toBe(true);
    expect(on.images![0]!.mimeType).toBe('image/png');
    expect(on.content).toContain('已附 1 张页面图到工具结果');
    expect(on.content).toContain(imagePath);
    expect(on.metadata?.attachToContext).toBe(true);
    expect(on.metadata?.attachedImages).toBe(1);

    rmSync(join(resolveToolResultImagesRoot(), sessionId), {
      recursive: true,
      force: true,
    });
  });

  it('Office 缺 LibreOffice ⇒ env_unavailable + hint；doc_inspect 暴露 render.ready', async () => {
    const pptxPath = join(dir, 'deck.pptx');
    writeFileSync(pptxPath, buildPptx());
    const soffice = resolveSofficePath();
    const result = await createDocumentRenderTool().execute(
      { file_path: pptxPath },
      CTX
    );
    if (!soffice) {
      expect(result.status).toBe('failure');
      expect(result.failureKind).toBe('env_unavailable');
      expect(result.metadata?.errorCode).toBe(
        MediaErrorCode.RENDER_BACKEND_UNAVAILABLE
      );
      expect(String(result.metadata?.hint)).toContain('LibreOffice');
    } else {
      // 环境具备 LibreOffice 时至少不应报"缺后端"
      expect(result.metadata?.errorCode).not.toBe(
        MediaErrorCode.RENDER_BACKEND_UNAVAILABLE
      );
    }

    const inspected = await createDocInspectTool().execute(
      { filePath: pptxPath },
      CTX
    );
    expect(inspected.status).toBe('success');
    const inspectedData = inspected.data as {
      render?: { ready: boolean; renderer?: string; reason?: string };
    };
    expect(typeof inspectedData.render?.ready).toBe('boolean');
    expect(inspected.content).toContain('渲染就绪');
  });
});

describe('renderService · LibreOffice Kit 优先（注入 probe / kitRunner）', () => {
  const KIT_ENTRY: OfficeKitCli = {
    runtime: process.execPath,
    cliPath: '/fake/libreoffice-kit/lib/cli.js',
  };
  const PNG_1X1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=';
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-render-kit-'));
    resetRenderReadinessCache();
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    resetRenderReadinessCache();
  });

  /** 复用本机真实 PDF 后端探测能力构造 probe；无 PDF 后端时返回 null（测试提前返回） */
  function pdfProbe(): RenderReadinessProbe | null {
    const pdf = getRenderReadiness('pdf');
    if (!pdf.ready) return null;
    return {
      resolveKitCli: () => KIT_ENTRY,
      resolveSofficePath: () => null,
      hasPdftoppm: () => pdf.renderer === 'pdftoppm',
      hasPdfJsCanvas: () => pdf.renderer === 'pdfjs',
    };
  }

  function makeXlsx(path: string): void {
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['项目', '数值'],
      ['A', 10],
      ['B', 20],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Summary');
    writeFileSync(path, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  }

  it('就绪探测：Kit 优先 label 为 libreoffice-kit+PDF 后端；Kit 与 soffice 都没有则不可用', () => {
    const withKit = getRenderReadiness('docx', {
      resolveKitCli: () => KIT_ENTRY,
      resolveSofficePath: () => null,
      hasPdftoppm: () => true,
      hasPdfJsCanvas: () => false,
    });
    expect(withKit).toEqual({
      ready: true,
      renderer: 'libreoffice-kit+pdftoppm',
    });
    const none = getRenderReadiness('docx', {
      resolveKitCli: () => null,
      resolveSofficePath: () => null,
      hasPdftoppm: () => true,
      hasPdfJsCanvas: () => false,
    });
    expect(none.ready).toBe(false);
    if (!none.ready) {
      expect(none.detail).toContain('LibreOffice');
      expect(none.detail).toContain('Kit');
    }
  });

  it('docx：无 Kit/soffice 时经 Microsoft Word COM 导出 PDF 后复用 PDF 渲染', async () => {
    const pdf = getRenderReadiness('pdf');
    if (!pdf.ready) return;
    const docx = join(dir, 'word-com.docx');
    writeFileSync(
      docx,
      buildZip([
        {
          name: 'word/document.xml',
          data: Buffer.from('<w:document><w:body/></w:document>'),
        },
      ])
    );
    let called = false;
    const res = await renderDocument(docx, {
      probe: {
        resolveKitCli: () => null,
        resolveSofficePath: () => null,
        hasWordCom: () => true,
        hasPdftoppm: () => pdf.renderer === 'pdftoppm',
        hasPdfJsCanvas: () => pdf.renderer === 'pdfjs',
      },
      pageRange: '1',
      dpi: 72,
      format: 'png',
      wordComRunner: async (_cmd, args) => {
        called = true;
        const out = args[args.indexOf('-OutPath') + 1]!;
        const status = args[args.indexOf('-StatusPath') + 1]!;
        writeFileSync(out, buildMinimalPdf(1));
        writeFileSync(status, 'OK', 'utf8');
        return { code: 0, stderr: '' };
      },
    });
    expect(called).toBe(true);
    expect(res.renderer.startsWith('word-com+')).toBe(true);
    expect(res.totalPages).toBe(1);
    expect(res.pageCount).toBe(1);
  });

  it('Office 页渲染：Kit convert 产出 PDF 后复用 PDF 渲染，返回 missingFonts', async () => {
    const probe = pdfProbe();
    if (!probe) return;
    const pptx = join(dir, 'kit-page.pptx');
    writeFileSync(pptx, buildPptx());
    const calls: string[][] = [];
    const res = await renderDocument(pptx, {
      probe,
      pageRange: '1',
      dpi: 72,
      format: 'png',
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const out = args[args.indexOf('--output') + 1]!;
        writeFileSync(out, buildMinimalPdf(2));
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            backend: 'native',
            missingFonts: ['KitFont'],
          }),
        };
      },
    });
    expect(calls[0]?.[0]).toBe('convert');
    expect(calls[0]).toContain('--input');
    expect(res.renderer.startsWith('libreoffice-kit+')).toBe(true);
    expect(res.totalPages).toBe(2);
    expect(res.pageCount).toBe(1);
    expect(res.pages[0]?.page).toBe(1);
    expect(res.missingFonts).toEqual(['KitFont']);
  });

  it('旧格式 .doc：映射到 docx 渲染管线（Kit convert → PDF → 页图）', async () => {
    const probe = pdfProbe();
    if (!probe) return;
    const doc = join(dir, 'legacy.doc');
    writeFileSync(
      doc,
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0])
    );
    const calls: string[][] = [];
    const res = await renderDocument(doc, {
      probe,
      pageRange: '1',
      dpi: 72,
      format: 'png',
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const out = args[args.indexOf('--output') + 1]!;
        writeFileSync(out, buildMinimalPdf(1));
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ backend: 'native', missingFonts: [] }),
        };
      },
    });
    expect(calls[0]?.[0]).toBe('convert');
    expect(calls[0]).toContain(doc);
    expect(res.format).toBe('docx');
    expect(res.renderer.startsWith('libreoffice-kit+')).toBe(true);
    expect(res.pageCount).toBe(1);
  });

  it('xlsx sheet/range：Kit 直接渲染 PNG，返回 manifest 元信息与 missingFonts', async () => {
    const probe = pdfProbe();
    if (!probe) return;
    const xlsx = join(dir, 'sheet.xlsx');
    makeXlsx(xlsx);
    const png = Buffer.from(PNG_1X1, 'base64');
    const calls: string[][] = [];
    const res = await renderDocument(xlsx, {
      probe,
      sheet: 'Summary',
      range: 'A1:B3',
      dpi: 72,
      format: 'png',
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const outDir = args[args.indexOf('--output-dir') + 1]!;
        mkdirSync(outDir, { recursive: true });
        const imgPath = join(outDir, 'page-0001.png');
        writeFileSync(imgPath, png);
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            schemaVersion: 1,
            pageCount: 1,
            images: [
              {
                index: 1,
                sheet: 'Summary',
                range: 'A1:B3',
                path: imgPath,
                width: 10,
                height: 10,
                byteLength: png.length,
              },
            ],
            missingFonts: ['SheetFont'],
          }),
        };
      },
    });
    expect(calls[0]?.[0]).toBe('render');
    expect(calls[0]).toContain('--sheet');
    expect(calls[0]?.[calls[0]!.indexOf('--sheet') + 1]).toBe('Summary');
    expect(calls[0]).toContain('--range');
    expect(calls[0]?.[calls[0]!.indexOf('--range') + 1]).toBe('A1:B3');
    expect(res.renderer).toBe('libreoffice-kit');
    expect(res.pageCount).toBe(1);
    expect(res.totalPages).toBe(1);
    expect(res.pages[0]?.format).toBe('png');
    expect(res.pages[0]?.width).toBe(10);
    expect(res.pages[0]?.height).toBe(10);
    expect(existsSync(res.pages[0]!.imagePath)).toBe(true);
    expect(res.missingFonts).toEqual(['SheetFont']);
    rmSync(join(res.pages[0]!.imagePath, '..', '..'), {
      recursive: true,
      force: true,
    });
  });

  it('sheet/range 参数约束：仅 xlsx、需 sheet、与 pageRange 互斥、需 Kit 引擎', async () => {
    const probe = pdfProbe();
    if (!probe) return;
    const xlsx = join(dir, 'constraints.xlsx');
    makeXlsx(xlsx);
    const pptx = join(dir, 'constraints.pptx');
    writeFileSync(pptx, buildPptx());

    const expectCode = async (run: () => Promise<unknown>, code: string) => {
      try {
        await run();
        throw new Error('should have thrown');
      } catch (err) {
        expectRenderError(err, code);
      }
    };

    await expectCode(
      () => renderDocument(pptx, { probe, sheet: 'Summary' }),
      'RENDER_INVALID_ARGUMENT'
    );
    await expectCode(
      () => renderDocument(xlsx, { probe, range: 'A1:B3' }),
      'RENDER_INVALID_ARGUMENT'
    );
    await expectCode(
      () =>
        renderDocument(xlsx, {
          probe,
          sheet: 'Summary',
          pageRange: '1',
        }),
      'RENDER_INVALID_ARGUMENT'
    );
    await expectCode(
      () =>
        renderDocument(xlsx, {
          probe: {
            resolveKitCli: () => null,
            resolveSofficePath: () => '/fake/soffice',
            hasPdftoppm: () => true,
            hasPdfJsCanvas: () => false,
          },
          sheet: 'Summary',
        }),
      'RENDER_BACKEND_UNAVAILABLE'
    );
  });
});
