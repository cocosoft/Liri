/**
 * PDFTool 页面操作（merge / extract_pages / rotate / reorder / delete_pages）
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFTool } from '@openliri/tool-office';
import {
  getPdfPageCount,
  getPdfPageRotationAngles,
} from '@openliri/infra/media/doc/pdfPageOperations';

function buildPdf(pageCount: number): Buffer {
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

const CTX = {} as never;

describe('PDFTool 页面操作', () => {
  let dir = '';
  let outDir = '';
  let pdfA = '';
  let pdfB = '';
  let tool: PDFTool;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'pdf-pages-tool-'));
    outDir = mkdtempSync(join(tmpdir(), 'pdf-pages-out-'));
    pdfA = join(dir, 'a.pdf');
    pdfB = join(dir, 'b.pdf');
    writeFileSync(pdfA, buildPdf(3));
    writeFileSync(pdfB, buildPdf(2));
    tool = new PDFTool(() => outDir);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  it('风险声明：页面操作均为 write，且与 isReadOnly 一致', () => {
    for (const action of [
      'merge',
      'extract_pages',
      'rotate',
      'reorder',
      'delete_pages',
      'watermark',
      'page_numbers',
      'set_metadata',
      'split',
      'crop',
      'insert_blank_page',
      'insert_pages',
    ]) {
      expect(tool.riskClassFor({ action })).toBe('write');
      expect(tool.isReadOnly({ action })).toBe(false);
    }
    expect(tool.riskClassFor({ action: 'generate' })).toBe('write');
    expect(tool.riskClassFor({ action: 'info' })).toBe('read');
  });

  it('merge：合并两个 PDF 并输出到指定文件名', async () => {
    const r = await tool.execute(
      { action: 'merge', filepaths: [pdfA, pdfB], filename: 'merged.pdf' },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(5);
    expect(existsSync(data.filePath)).toBe(true);
    expect(await getPdfPageCount(readFileSync(data.filePath))).toBe(5);
  });

  it('extract_pages：按范围提取页面', async () => {
    const r = await tool.execute(
      {
        action: 'extract_pages',
        filepath: pdfA,
        pages: '1,3',
        filename: 'extracted.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string; pages: number };
    expect(data.pages).toBe(2);
  });

  it('rotate：按页旋转并叠加角度', async () => {
    const r = await tool.execute(
      {
        action: 'rotate',
        filepath: pdfA,
        pages: '1',
        rotation: 90,
        filename: 'rotated.pdf',
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as { filePath: string };
    expect(await getPdfPageRotationAngles(readFileSync(data.filePath))).toEqual(
      [90, 0, 0]
    );
  });

  it('reorder / delete_pages：重排与删除', async () => {
    const reordered = await tool.execute(
      {
        action: 'reorder',
        filepath: pdfA,
        order: [3, 1, 2],
        filename: 'reordered.pdf',
      },
      CTX
    );
    expect(reordered.success).toBe(true);
    expect((reordered.data as { pages: number }).pages).toBe(3);

    const deleted = await tool.execute(
      {
        action: 'delete_pages',
        filepath: pdfA,
        pages: '2',
        filename: 'deleted.pdf',
      },
      CTX
    );
    expect(deleted.success).toBe(true);
    expect((deleted.data as { pages: number }).pages).toBe(2);
  });

  it('缺文件 / 非法范围 / 非法旋转 / 覆盖源文件均 fail-closed', async () => {
    const missing = await tool.execute(
      {
        action: 'extract_pages',
        filepath: join(dir, 'missing.pdf'),
        pages: '1',
      },
      CTX
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');

    const badRange = await tool.execute(
      { action: 'extract_pages', filepath: pdfA, pages: '9-10' },
      CTX
    );
    expect(badRange.success).toBe(false);
    expect(String(badRange.error)).toContain('PAGE_RANGE_INVALID');

    const badRotation = await tool.execute(
      { action: 'rotate', filepath: pdfA, rotation: 45 },
      CTX
    );
    expect(badRotation.success).toBe(false);
    expect(String(badRotation.error)).toContain('INVALID_ARGUMENT');

    const sourceInOutDir = join(outDir, 'source.pdf');
    writeFileSync(sourceInOutDir, buildPdf(1));
    const overwrite = await tool.execute(
      { action: 'rotate', filepath: sourceInOutDir, filename: 'source.pdf' },
      CTX
    );
    expect(overwrite.success).toBe(false);
    expect(String(overwrite.error)).toContain('不能覆盖源 PDF');
  });
});
