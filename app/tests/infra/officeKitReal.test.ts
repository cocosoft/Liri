/**
 * K1（2026-12-20）：LibreOffice Kit 真实引擎集成回归（缺 Kit 时如实跳过，不伪造通过）。
 *
 * 运行前用 LIRI_LIBREOFFICE_KIT_CLI + LIRI_LIBREOFFICE_KIT_RUNTIME 指向已安装的 kit 包。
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
import { join } from 'node:path';
import * as XLSX from 'xlsx';
import { createNativeDocx, createNativeXlsx } from '@openliri/tool-office';
import { resolveOfficeKitCli } from '@openliri/infra/media/doc/officeKitAdapter';
import {
  exportOfficeToPdf,
  recalculateXlsxFormulas,
} from '@openliri/infra/media/doc/officeExportService';
import {
  getRenderReadiness,
  renderDocument,
} from '@openliri/infra/media/doc/renderService';

const HAS_KIT = resolveOfficeKitCli() !== null;
/** CI 真机模式（LIRI_OFFICE_KIT_REQUIRE=1）：缺 Kit 或渲染后端不齐时显式失败，禁止静默跳过假绿 */
const REQUIRE_KIT = process.env.LIRI_OFFICE_KIT_REQUIRE === '1';

describe('LibreOffice Kit 真实引擎集成（K1）', () => {
  let dir = '';

  beforeAll(() => {
    if (REQUIRE_KIT) {
      const kit = resolveOfficeKitCli();
      expect(kit).not.toBeNull();
      console.log(
        `[officeKitReal] require mode: runtime=${kit?.runtime ?? 'missing'} cli=${kit?.cliPath ?? 'missing'}`
      );
      expect(getRenderReadiness('docx').ready).toBe(true);
      expect(getRenderReadiness('xlsx').ready).toBe(true);
    }
    dir = mkdtempSync(join(tmpdir(), 'office-kit-real-'));
  });
  afterAll(() => {
    for (let i = 0; i < 5; i++) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        // @ignore-catch — Windows 下引擎退出/句柄释放可能滞后，重试清理临时目录
      }
    }
  });

  it('真实 Kit：docx → PDF 导出（%PDF- 头，非空）', async () => {
    if (!HAS_KIT) return;
    const input = createNativeDocx(
      'kit-doc',
      '# 标题\n\n中文正文段落',
      dir
    ).filePath;
    const out = join(dir, 'out', 'kit-doc.pdf');
    const res = await exportOfficeToPdf(input, out);
    expect(res.filePath).toBe(out);
    expect(res.size).toBeGreaterThan(0);
    expect(readFileSync(out).subarray(0, 5).toString()).toBe('%PDF-');
    expect(Array.isArray(res.missingFonts ?? [])).toBe(true);
  }, 60000);

  it('真实 Kit：xlsx 公式重算（公式保留，缓存值刷新为 30）', async () => {
    if (!HAS_KIT) return;
    const input = createNativeXlsx(
      'Summary',
      '| 项目 | 数值 |\n|---|---|\n| A | 10 |\n| B | 20 |\n| 合计 | =SUM(B2:B3) |',
      dir
    ).filePath;
    const out = join(dir, 'out', 'kit-calc.xlsx');
    const res = await recalculateXlsxFormulas(input, out);
    expect(res.formulaCount).toBeGreaterThanOrEqual(1);
    expect(res.preservedFormulas).toBe(res.formulaCount);

    const wb = XLSX.read(readFileSync(out), {
      type: 'buffer',
      cellFormula: true,
    });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    const formulaCell = Object.entries(sheet).find(
      ([, cell]) => typeof (cell as { f?: unknown } | undefined)?.f === 'string'
    )?.[1] as { f?: string; v?: unknown } | undefined;
    expect(formulaCell?.f).toContain('SUM');
    expect(Number(formulaCell?.v)).toBe(30);
  }, 60000);

  it('真实 Kit：旧格式 .xls → PDF 导出（复用 Kit 转换路径）', async () => {
    if (!HAS_KIT) return;
    // SheetJS biff8 writer 不写公式；本用例验证 BIFF8 旧容器经 Kit 转 PDF
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['项目', '数值'],
      ['A', 2],
      ['B', 3],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Summary');
    const input = join(dir, 'legacy.xls');
    writeFileSync(input, XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }));
    const out = join(dir, 'out', 'legacy-xls.pdf');
    const res = await exportOfficeToPdf(input, out);
    expect(res.size).toBeGreaterThan(0);
    expect(readFileSync(out).subarray(0, 5).toString()).toBe('%PDF-');
  }, 60000);

  it('真实 Kit：docx 渲染第 1 页（renderer 含 libreoffice-kit）', async () => {
    if (!HAS_KIT) return;
    const readiness = getRenderReadiness('docx');
    if (!readiness.ready) return; // 本机缺 PDF 栅格后端时如实跳过
    const input = createNativeDocx(
      'kit-render',
      '# 标题\n\n正文',
      dir
    ).filePath;
    const res = await renderDocument(input, {
      pageRange: '1',
      dpi: 72,
      format: 'png',
    });
    expect(res.renderer).toContain('libreoffice-kit');
    expect(res.pageCount).toBe(1);
    expect(res.pages[0]!.bytes).toBeGreaterThan(0);
    expect(existsSync(res.pages[0]!.imagePath)).toBe(true);
  }, 60000);

  it('真实 Kit：xlsx 按 sheet/range 渲染（PNG，renderer=libreoffice-kit）', async () => {
    if (!HAS_KIT) return;
    const readiness = getRenderReadiness('xlsx');
    if (!readiness.ready) return;
    const input = createNativeXlsx(
      'Summary',
      '| 项目 | 数值 |\n|---|---|\n| A | 10 |\n| B | 20 |',
      dir
    ).filePath;
    const res = await renderDocument(input, {
      sheet: 'Summary',
      range: 'A1:B3',
      dpi: 72,
      format: 'png',
    });
    expect(res.renderer).toBe('libreoffice-kit');
    expect(res.pageCount).toBeGreaterThanOrEqual(1);
    expect(res.pages[0]!.format).toBe('png');
    expect(existsSync(res.pages[0]!.imagePath)).toBe(true);
  }, 60000);
});
