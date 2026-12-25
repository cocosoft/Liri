/**
 * 阶段 3（2026-12-25）：doc_generate 可选自动导出 PDF
 * - export_pdf=true 且导出成功：写入 output/<base>.pdf，返回 pdfPath；
 * - 缺引擎/导出失败：生成仍成功，返回 pdfSkippedReason 且输出如实说明未执行；
 * - html 不支持导出 PDF（如实跳过）。
 */
import { describe, expect, it, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocGenerateTool } from '@openliri/tool-office';

const CTX = {} as never;

describe('doc_generate 自动导出 PDF（阶段 3）', () => {
  let dir = '';
  const prevHome = process.env.LIRI_HOME;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'doc-export-pdf-'));
    process.env.LIRI_HOME = dir;
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('export_pdf=true 成功：写出同名 PDF 并返回 pdfPath', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4\n%fake-pdf\n');
    const calls: string[] = [];
    const tool = new DocGenerateTool({
      exportPdf: async (inputPath: string) => {
        calls.push(inputPath);
        return { content: pdfBytes, bytes: pdfBytes.length };
      },
    });
    const r = await tool.execute(
      {
        title: '导出测试',
        content: '# 标题\n\n正文',
        type: 'docx',
        export_pdf: true,
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as {
      filePath: string;
      pdfPath?: string;
      pdfSkippedReason?: string;
    };
    expect(data.pdfSkippedReason).toBeUndefined();
    expect(data.pdfPath).toBeTruthy();
    expect(data.pdfPath).toBe(data.filePath.replace(/\.[^.]+$/, '.pdf'));
    expect(calls).toEqual([data.filePath]);
    expect(existsSync(data.pdfPath!)).toBe(true);
    expect(readFileSync(data.pdfPath!).equals(pdfBytes)).toBe(true);
    expect(String(r.output)).toContain('PDF 已导出');
  }, 60000);

  it('缺引擎/导出失败：生成仍成功，返回 pdfSkippedReason 并如实说明未执行', async () => {
    const tool = new DocGenerateTool({
      exportPdf: async () => {
        throw new Error('未找到 LibreOffice（soffice）或 LibreOffice Kit');
      },
    });
    const r = await tool.execute(
      {
        title: '缺引擎',
        content: '# 标题\n\n正文',
        type: 'docx',
        export_pdf: true,
      },
      CTX
    );
    expect(r.success).toBe(true);
    const data = r.data as {
      filePath: string;
      pdfPath?: string;
      pdfSkippedReason?: string;
    };
    expect(data.filePath).toBeTruthy();
    expect(existsSync(data.filePath)).toBe(true);
    expect(data.pdfPath).toBeUndefined();
    expect(data.pdfSkippedReason).toContain('LibreOffice');
    expect(String(r.output)).toContain('PDF 导出未执行：未找到 LibreOffice');
  }, 60000);

  it('未传 export_pdf：不导出 PDF（默认关闭）', async () => {
    let called = 0;
    const tool = new DocGenerateTool({
      exportPdf: async () => {
        called += 1;
        return { content: Buffer.from('%PDF-'), bytes: 5 };
      },
    });
    const r = await tool.execute(
      { title: '默认不导出', content: '# 标题', type: 'docx' },
      CTX
    );
    expect(r.success).toBe(true);
    expect(called).toBe(0);
    const data = r.data as { pdfPath?: string };
    expect(data.pdfPath).toBeUndefined();
    expect(String(r.output)).not.toContain('PDF 已导出');
  }, 60000);

  it('html + export_pdf=true：如实跳过（不调用导出器）', async () => {
    let called = 0;
    const tool = new DocGenerateTool({
      exportPdf: async () => {
        called += 1;
        return { content: Buffer.from('%PDF-'), bytes: 5 };
      },
    });
    const r = await tool.execute(
      {
        title: '网页',
        content: '# 标题',
        type: 'html',
        export_pdf: true,
      },
      CTX
    );
    expect(r.success).toBe(true);
    expect(called).toBe(0);
    const data = r.data as { pdfPath?: string; pdfSkippedReason?: string };
    expect(data.pdfPath).toBeUndefined();
    expect(data.pdfSkippedReason).toContain('html');
    expect(String(r.output)).toContain('PDF 导出未执行');
  });
});
