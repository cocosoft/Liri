/**
 * Office → PDF 导出 与 xlsx 公式重算 回归（2026-12-19，Phase 1 T1-4 / T1-5）。
 * 使用注入 runner 模拟 LibreOffice，不依赖本机安装。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as XLSX from 'xlsx';
import {
  exportOfficeDocument,
  exportOfficeToPdf,
  recalculateXlsxFormulas,
} from '@openliri/infra/media/doc/officeExportService';
import { renderDocument } from '@openliri/infra/media/doc/renderService';
import { DocumentRenderError } from '@openliri/infra/media/doc/renderErrors';
import type { OfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';

const FAKE_KIT: OfficeKitCli = {
  runtime: process.execPath,
  cliPath: '/fake/libreoffice-kit/lib/cli.js',
};

function makeWorkbookBuffer(formula: boolean): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['名称', '金额'],
    ['A', 1],
    ['合计', 0],
  ]);
  ws['B3'] = formula ? { t: 'n', v: 1, f: 'SUM(B2:B2)' } : { t: 'n', v: 1 };
  (ws as Record<string, unknown>)['!ref'] = 'A1:B3';
  XLSX.utils.book_append_sheet(wb, ws, '表1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

describe('Office → PDF 导出 / 公式重算（注入 runner）', () => {
  let dir = '';
  let fakeSoffice = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-export-'));
    fakeSoffice = join(dir, 'soffice-fake');
    writeFileSync(fakeSoffice, 'fake');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('exportOfficeToPdf：产出 %PDF- 文件并清理临时目录', async () => {
    const input = join(dir, 'report.docx');
    const output = join(dir, 'out', 'report.pdf');
    writeFileSync(input, 'docx-placeholder');
    let capturedArgs: string[] = [];
    let outDir = '';

    const result = await exportOfficeToPdf(input, output, {
      sofficePath: fakeSoffice,
      runner: async (_cmd, args) => {
        capturedArgs = [...args];
        const idx = args.indexOf('--outdir');
        outDir = args[idx + 1]!;
        const pdfName = `${basename(input).replace(/\.[^.]+$/, '')}.pdf`;
        writeFileSync(
          join(outDir, pdfName),
          Buffer.from('%PDF-1.7\n% fake export\n%%EOF\n')
        );
        return { code: 0, stderr: '' };
      },
    });

    expect(result.filePath).toBe(output);
    expect(result.size).toBeGreaterThan(0);
    expect(readFileSync(output).subarray(0, 5).toString()).toBe('%PDF-');
    expect(capturedArgs).toContain('--headless');
    expect(capturedArgs).toContain('pdf');
    expect(existsSync(dirname(outDir))).toBe(false); // 临时工作目录已清理
  });

  it('exportOfficeToPdf：非 PDF 输出 ⇒ RENDER_FAILED 且不落盘', async () => {
    const input = join(dir, 'bad.docx');
    const output = join(dir, 'out', 'bad.pdf');
    writeFileSync(input, 'docx-placeholder');
    await expect(
      exportOfficeToPdf(input, output, {
        sofficePath: fakeSoffice,
        runner: async (_cmd, args) => {
          const idx = args.indexOf('--outdir');
          const outDir = args[idx + 1]!;
          const pdfName = `${basename(input).replace(/\.[^.]+$/, '')}.pdf`;
          writeFileSync(join(outDir, pdfName), 'not-a-pdf');
          return { code: 0, stderr: '' };
        },
      })
    ).rejects.toMatchObject({ code: 'RENDER_FAILED' });
    expect(existsSync(output)).toBe(false);
  });

  it('exportOfficeToPdf：缺 LibreOffice ⇒ RENDER_BACKEND_UNAVAILABLE', async () => {
    const input = join(dir, 'a.docx');
    writeFileSync(input, 'docx');
    let caught: unknown;
    try {
      await exportOfficeToPdf(input, join(dir, 'a.pdf'), {
        sofficePath: join(dir, 'missing-soffice'),
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentRenderError);
    expect((caught as DocumentRenderError).code).toBe(
      'RENDER_BACKEND_UNAVAILABLE'
    );
  });

  it('recalculateXlsxFormulas：保留公式并更新缓存值', async () => {
    const input = join(dir, 'book.xlsx');
    const output = join(dir, 'out', 'book.recalc.xlsx');
    writeFileSync(input, makeWorkbookBuffer(true));
    let capturedArgs: string[] = [];
    let workDir = '';

    const result = await recalculateXlsxFormulas(input, output, {
      sofficePath: fakeSoffice,
      runner: async (_cmd, args) => {
        capturedArgs = [...args];
        const idx = args.indexOf('--outdir');
        const outDir = args[idx + 1]!;
        workDir = dirname(outDir);
        // 模拟 LibreOffice 重算：公式保留，缓存值从 1 更新为 2
        const wb = XLSX.read(makeWorkbookBuffer(true), {
          type: 'buffer',
          cellFormula: true,
        });
        const ws = wb.Sheets[wb.SheetNames[0]!]!;
        ws['B3'] = { t: 'n', f: 'SUM(B2:B2)', v: 2 };
        writeFileSync(
          join(outDir, basename(input)),
          XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
        );
        return { code: 0, stderr: '' };
      },
    });

    expect(result.filePath).toBe(output);
    expect(result.formulaCount).toBe(1);
    expect(result.preservedFormulas).toBe(1);
    expect(result.cachedCount).toBe(1);
    expect(capturedArgs).toContain('--convert-to');
    expect(capturedArgs).toContain('xlsx');
    expect(existsSync(workDir)).toBe(false);

    const wb = XLSX.read(readFileSync(output), {
      type: 'buffer',
      cellFormula: true,
    });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    expect(ws['B3']?.f).toBe('SUM(B2:B2)');
    expect(ws['B3']?.v).toBe(2);
  });

  it('recalculateXlsxFormulas：公式被替换为常量 ⇒ 失败且不覆盖已有目标', async () => {
    const input = join(dir, 'loss.xlsx');
    const output = join(dir, 'out', 'loss.xlsx');
    writeFileSync(input, makeWorkbookBuffer(true));
    let caught: unknown;
    try {
      await recalculateXlsxFormulas(input, output, {
        sofficePath: fakeSoffice,
        runner: async (_cmd, args) => {
          const idx = args.indexOf('--outdir');
          const outDir = args[idx + 1]!;
          writeFileSync(
            join(outDir, basename(input)),
            makeWorkbookBuffer(false)
          );
          return { code: 0, stderr: '' };
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentRenderError);
    expect((caught as DocumentRenderError).code).toBe('RENDER_FAILED');
    expect(String((caught as Error).message)).toContain('公式丢失');
    expect(existsSync(output)).toBe(false);
  });

  it('exportOfficeToPdf：Kit 优先（无需 soffice），透传 missingFonts', async () => {
    const input = join(dir, 'kit-report.docx');
    const output = join(dir, 'out', 'kit-report.pdf');
    writeFileSync(input, 'docx');
    const calls: string[][] = [];
    const result = await exportOfficeToPdf(input, output, {
      kit: FAKE_KIT,
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const dest = args[args.indexOf('--output') + 1]!;
        writeFileSync(dest, '%PDF-1.7\n% kit export\n%%EOF\n');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            backend: 'native',
            missingFonts: ['FakeFont'],
          }),
        };
      },
    });
    expect(result.filePath).toBe(output);
    expect(result.missingFonts).toEqual(['FakeFont']);
    expect(readFileSync(output).subarray(0, 5).toString()).toBe('%PDF-');
    expect(calls[0]?.[0]).toBe('convert');
    expect(calls[0]).toContain(input);
  });

  it('exportOfficeToPdf：Kit 报 unavailable 时回退系统 soffice', async () => {
    const input = join(dir, 'fallback-report.docx');
    const output = join(dir, 'out', 'fallback-report.pdf');
    writeFileSync(input, 'docx');
    let sofficeCalled = false;
    const result = await exportOfficeToPdf(input, output, {
      kit: FAKE_KIT,
      kitRunner: async () => ({
        ok: false,
        code: 1,
        stderr: '',
        stdout: '',
        errorCode: 'unavailable',
        errorMessage: 'engine missing',
      }),
      sofficePath: fakeSoffice,
      runner: async (_cmd, args) => {
        sofficeCalled = true;
        const outDir = args[args.indexOf('--outdir') + 1]!;
        writeFileSync(
          join(outDir, `${basename(input).replace(/\.[^.]+$/, '')}.pdf`),
          '%PDF-1.7\n% soffice fallback\n%%EOF\n'
        );
        return { code: 0, stderr: '' };
      },
    });
    expect(result.filePath).toBe(output);
    expect(sofficeCalled).toBe(true);
  });

  it('exportOfficeToPdf：无 LibreOffice/Kit 时 docx 回退 Microsoft Word COM', async () => {
    const input = join(dir, 'word-com.docx');
    const output = join(dir, 'out', 'word-com.pdf');
    writeFileSync(input, 'docx');
    const calls: string[][] = [];

    const result = await exportOfficeToPdf(input, output, {
      kit: null,
      wordComRunner: async (cmd, args) => {
        calls.push(args);
        expect(cmd.toLowerCase()).toContain('powershell');
        const out = args[args.indexOf('-OutPath') + 1]!;
        const status = args[args.indexOf('-StatusPath') + 1]!;
        writeFileSync(out, '%PDF-1.7\n% word com export\n%%EOF\n');
        writeFileSync(status, 'OK', 'utf8');
        return { code: 0, stderr: '' };
      },
    });

    expect(result.filePath).toBe(output);
    expect(readFileSync(output).subarray(0, 5).toString()).toBe('%PDF-');
    expect(calls[0]).toContain('-InPath');
    expect(calls[0]).toContain(input);
    expect(calls[0]).toContain('-ExecutionPolicy');
    const outPath = calls[0]![calls[0]!.indexOf('-OutPath') + 1]!;
    expect(existsSync(dirname(outPath))).toBe(false); // 临时工作目录已清理
  });

  it('exportOfficeToPdf：Word COM 报密码保护 ⇒ RENDER_ENCRYPTED', async () => {
    const input = join(dir, 'word-com-enc.docx');
    writeFileSync(input, 'docx');
    let caught: unknown;
    try {
      await exportOfficeToPdf(input, join(dir, 'out', 'word-com-enc.pdf'), {
        kit: null,
        wordComRunner: async (_cmd, args) => {
          const status = args[args.indexOf('-StatusPath') + 1]!;
          writeFileSync(status, 'The document is password protected', 'utf8');
          return { code: 1, stderr: '' };
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DocumentRenderError);
    expect((caught as DocumentRenderError).code).toBe('RENDER_ENCRYPTED');
  });

  it('exportOfficeToPdf：非 Word 格式（pptx）不走 Word COM 回退', async () => {
    const input = join(dir, 'deck.pptx');
    writeFileSync(input, 'pptx');
    let called = false;
    await expect(
      exportOfficeToPdf(input, join(dir, 'out', 'deck.pdf'), {
        kit: null,
        sofficePath: join(dir, 'missing-soffice'),
        wordComRunner: async () => {
          called = true;
          return { code: 0, stderr: '' };
        },
      })
    ).rejects.toMatchObject({ code: 'RENDER_BACKEND_UNAVAILABLE' });
    expect(called).toBe(false);
  });

  it('recalculateXlsxFormulas：Kit 优先，公式保留且缓存值更新', async () => {
    const input = join(dir, 'book-kit.xlsx');
    const output = join(dir, 'out', 'book-kit.recalc.xlsx');
    writeFileSync(input, makeWorkbookBuffer(true));
    const calls: string[][] = [];
    const result = await recalculateXlsxFormulas(input, output, {
      kit: FAKE_KIT,
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const dest = args[args.indexOf('--output') + 1]!;
        const wb = XLSX.read(makeWorkbookBuffer(true), {
          type: 'buffer',
          cellFormula: true,
        });
        const ws = wb.Sheets[wb.SheetNames[0]!]!;
        ws['B3'] = { t: 'n', f: 'SUM(B2:B2)', v: 5 };
        writeFileSync(
          dest,
          XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
        );
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            backend: 'native',
            missingFonts: ['RecalcFont'],
          }),
        };
      },
    });
    expect(calls[0]?.[0]).toBe('recalculate');
    expect(result.formulaCount).toBe(1);
    expect(result.preservedFormulas).toBe(1);
    expect(result.cachedCount).toBe(1);
    expect(result.missingFonts).toEqual(['RecalcFont']);
    const wb = XLSX.read(readFileSync(output), {
      type: 'buffer',
      cellFormula: true,
    });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    expect(ws['B3']?.f).toBe('SUM(B2:B2)');
    expect(ws['B3']?.v).toBe(5);
  });

  it('未注入选项时按环境变量自动解析 Kit 并优先使用', async () => {
    const cli = join(dir, 'kit-cli-env.js');
    writeFileSync(
      cli,
      [
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        'const v = (f) => args[args.indexOf(f) + 1];',
        "if (args[0] === 'convert') {",
        "  fs.writeFileSync(v('--output'), '%PDF-1.7\\n% env kit\\n%%EOF\\n');",
        "  process.stdout.write(JSON.stringify({ backend: 'native', missingFonts: ['EnvFont'] }));",
        '}',
      ].join('\n')
    );
    const input = join(dir, 'env-kit.docx');
    const output = join(dir, 'out', 'env-kit.pdf');
    writeFileSync(input, 'docx');
    const prevCli = process.env.LIRI_LIBREOFFICE_KIT_CLI;
    const prevRuntime = process.env.LIRI_LIBREOFFICE_KIT_RUNTIME;
    process.env.LIRI_LIBREOFFICE_KIT_CLI = cli;
    process.env.LIRI_LIBREOFFICE_KIT_RUNTIME = process.execPath;
    try {
      const result = await exportOfficeToPdf(input, output);
      expect(result.filePath).toBe(output);
      expect(result.missingFonts).toEqual(['EnvFont']);
    } finally {
      if (prevCli === undefined) delete process.env.LIRI_LIBREOFFICE_KIT_CLI;
      else process.env.LIRI_LIBREOFFICE_KIT_CLI = prevCli;
      if (prevRuntime === undefined)
        delete process.env.LIRI_LIBREOFFICE_KIT_RUNTIME;
      else process.env.LIRI_LIBREOFFICE_KIT_RUNTIME = prevRuntime;
    }
  });

  it('exportOfficeToPdf：旧格式 .doc/.ppt 复用 Kit 导出 PDF；非法扩展名仍拒绝', async () => {
    for (const ext of ['.doc', '.ppt']) {
      const input = join(dir, `legacy${ext}`);
      const output = join(dir, 'out', `legacy${ext}.pdf`);
      writeFileSync(input, 'legacy-binary');
      const calls: string[][] = [];
      const result = await exportOfficeToPdf(input, output, {
        kit: FAKE_KIT,
        kitRunner: async (_entry, args) => {
          calls.push(args);
          const dest = args[args.indexOf('--output') + 1]!;
          writeFileSync(dest, '%PDF-1.7\n% legacy kit\n%%EOF\n');
          return {
            ok: true,
            code: 0,
            stderr: '',
            stdout: JSON.stringify({ backend: 'native', missingFonts: [] }),
          };
        },
      });
      expect(result.filePath).toBe(output);
      expect(calls[0]?.[0]).toBe('convert');
      expect(calls[0]).toContain(input);
      expect(readFileSync(output).subarray(0, 5).toString()).toBe('%PDF-');
    }

    const txt = join(dir, 'not-office.txt');
    writeFileSync(txt, 'plain');
    let kitCalled = false;
    try {
      await exportOfficeToPdf(txt, join(dir, 'out', 'not-office.pdf'), {
        kit: FAKE_KIT,
        kitRunner: async () => {
          kitCalled = true;
          return { ok: true, code: 0, stderr: '', stdout: '{}' };
        },
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DocumentRenderError);
      expect((err as DocumentRenderError).code).toBe('RENDER_FAILED');
    }
    expect(kitCalled).toBe(false);
  });

  it('recalculateXlsxFormulas：旧格式 .xls 在 Kit 可用时可重算并输出 xlsx', async () => {
    const input = join(dir, 'legacy-book.xls');
    const output = join(dir, 'out', 'legacy-book.xlsx');
    writeFileSync(input, makeWorkbookBuffer(true));
    const calls: string[][] = [];
    const result = await recalculateXlsxFormulas(input, output, {
      kit: FAKE_KIT,
      kitRunner: async (_entry, args) => {
        calls.push(args);
        const dest = args[args.indexOf('--output') + 1]!;
        const wb = XLSX.read(makeWorkbookBuffer(true), {
          type: 'buffer',
          cellFormula: true,
        });
        const ws = wb.Sheets[wb.SheetNames[0]!]!;
        ws['B3'] = { t: 'n', f: 'SUM(B2:B2)', v: 7 };
        writeFileSync(
          dest,
          XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
        );
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ backend: 'native', missingFonts: [] }),
        };
      },
    });
    expect(calls[0]?.[0]).toBe('recalculate');
    expect(result.formulaCount).toBe(1);
    expect(result.filePath).toBe(output);
    const wb = XLSX.read(readFileSync(output), {
      type: 'buffer',
      cellFormula: true,
    });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    expect(ws['B3']?.v).toBe(7);
  });
});

describe('统一导出服务 exportOfficeDocument（注入 runner）', () => {
  let dir = '';
  let fakeSoffice = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'office-doc-export-'));
    fakeSoffice = join(dir, 'soffice-fake');
    writeFileSync(fakeSoffice, 'fake');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('pdf：经 LibreOffice 生成 %PDF- 内容并返回类型/文件名', async () => {
    const input = join(dir, 'report.docx');
    writeFileSync(input, 'docx-placeholder');
    const result = await exportOfficeDocument(input, 'pdf', {
      sofficePath: fakeSoffice,
      runner: async (_cmd, args) => {
        const idx = args.indexOf('--outdir');
        const outDir = args[idx + 1]!;
        writeFileSync(join(outDir, 'report.pdf'), '%PDF-1.7\n%%EOF\n');
        return { code: 0, stderr: '' };
      },
    });
    expect(result.format).toBe('pdf');
    expect(result.fileName).toBe('report.pdf');
    expect(result.contentType).toBe('application/pdf');
    expect(result.content.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('png：page 非法 ⇒ RENDER_INVALID_ARGUMENT（不触发渲染）', async () => {
    const input = join(dir, 'page.docx');
    writeFileSync(input, 'docx');
    await expect(
      exportOfficeDocument(input, 'png', { page: 0 })
    ).rejects.toMatchObject({ code: 'RENDER_INVALID_ARGUMENT' });
  });

  it('同格式导出：docx → docx 原样返回', async () => {
    const input = join(dir, 'same.docx');
    const bytes = Buffer.from('original-docx-bytes');
    writeFileSync(input, bytes);
    const result = await exportOfficeDocument(input, 'docx');
    expect(result.content.equals(bytes)).toBe(true);
    expect(result.contentType).toContain('wordprocessingml');
    expect(result.fileName).toBe('same.docx');
  });

  it('txt：经 LibreOffice 转换返回 UTF-8 文本', async () => {
    const input = join(dir, 'note.docx');
    writeFileSync(input, 'docx');
    let seenArgs: string[] = [];
    const result = await exportOfficeDocument(input, 'txt', {
      sofficePath: fakeSoffice,
      runner: async (_cmd, args) => {
        seenArgs = [...args];
        const outDir = args[args.indexOf('--outdir') + 1]!;
        writeFileSync(join(outDir, 'note.txt'), 'hello');
        return { code: 0, stderr: '' };
      },
    });
    expect(seenArgs).toContain('txt:Text (encoded):UTF8');
    expect(result.content.toString('utf8')).toBe('hello');
    expect(result.contentType).toContain('text/plain');
    expect(result.fileName).toBe('note.txt');
  });

  it('csv：xlsx 多工作表必须指定 sheet，指定后导出该表', async () => {
    const input = join(dir, 'multi.xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['a', 'b'],
        [1, 2],
      ]),
      '表1'
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['x', 'y'],
        [3, 4],
      ]),
      '表2'
    );
    writeFileSync(
      input,
      XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
    );
    await expect(exportOfficeDocument(input, 'csv')).rejects.toMatchObject({
      code: 'RENDER_INVALID_ARGUMENT',
    });
    const result = await exportOfficeDocument(input, 'csv', {
      sheet: '表2',
    });
    expect(result.content.toString('utf8')).toContain('x,y');
    expect(result.content.toString('utf8')).toContain('3,4');
    expect(result.fileName).toBe('multi.csv');
  });

  it('不支持的目标格式/来源组合 ⇒ RENDER_UNSUPPORTED_FORMAT', async () => {
    const input = join(dir, 'doc.docx');
    writeFileSync(input, 'docx');
    await expect(exportOfficeDocument(input, 'exe')).rejects.toMatchObject({
      code: 'RENDER_UNSUPPORTED_FORMAT',
    });
    await expect(exportOfficeDocument(input, 'csv')).rejects.toMatchObject({
      code: 'RENDER_UNSUPPORTED_FORMAT',
    });
  });

  it('pdf 页范围切片：仅输出所选页，越界如实报错', async () => {
    const input = join(dir, 'two-pages.pdf');
    writeFileSync(input, buildMinimalPdf(3));

    const sliced = await exportOfficeDocument(input, 'pdf', {
      pages: '2',
      dpi: 72,
    });
    expect(sliced.format).toBe('pdf');
    expect(sliced.contentType).toBe('application/pdf');
    expect(sliced.pageCount).toBe(1);
    expect(sliced.content.subarray(0, 5).toString()).toBe('%PDF-');
    // 矢量页复制（不再栅格化为 JPEG XObject）
    expect(sliced.content.includes(Buffer.from('/DCTDecode'))).toBe(false);

    // 产物可被真实 PDF 渲染器解析，且仅含 1 页
    const out = join(dir, 'sliced.pdf');
    writeFileSync(out, sliced.content);
    const rendered = await renderDocument(out, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    expect(rendered.totalPages).toBe(1);

    // pages=all 保持整份 PDF 原样返回
    const all = await exportOfficeDocument(input, 'pdf', { pages: 'all' });
    expect(all.pageCount).toBeUndefined();

    await expect(
      exportOfficeDocument(input, 'pdf', { pages: '9-10' })
    ).rejects.toMatchObject({ code: 'RENDER_PAGE_RANGE_INVALID' });
  });
});

/** 最小合法多页 PDF（与 documentRender.test 同构），供切片测试验证解析链路 */
function buildMinimalPdf(pageCount: number): Buffer {
  const bodies: Record<number, string> = {};
  const pageIds: number[] = [];
  const stream = '0 0 1 rg 20 20 100 100 re f';
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    bodies[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${contentId} 0 R >>`;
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
