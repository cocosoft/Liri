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
  exportOfficeToPdf,
  recalculateXlsxFormulas,
} from '@openliri/infra/media/doc/officeExportService';
import { DocumentRenderError } from '@openliri/infra/media/doc/renderErrors';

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
});
