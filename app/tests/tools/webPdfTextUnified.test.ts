/**
 * web 侧 PDF 文本抽取收敛回归（2026-12-21，Phase 3）。
 *
 * `extractPdfTextFromBuffer` 复用 infra `PdfTextLayer` 统一 pdfjs 入口：
 * - 正常 PDF：返回前 N 页文本（受 maxChars 限制）；
 * - 非法字节：返回空串（不抛错，调用方保留原 snippet）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PDFTool } from '@openliri/tool-office';
import { extractPdfTextFromBuffer } from '@openliri/tool-web/WebFetchTool/pdfText';

describe('extractPdfTextFromBuffer · 复用 infra PdfTextLayer', () => {
  it('提取 PDF 正文并按 maxChars 截断', async () => {
    const pdfTool = new PDFTool();
    const generated = await pdfTool.execute(
      {
        action: 'generate',
        title: 'Web PDF',
        content: 'Hello web search pdf text extraction',
        filename: 'web.pdf',
      },
      {} as never
    );
    expect(generated.success).toBe(true);
    const filePath = (generated.data as { filePath: string }).filePath;
    const buffer = readFileSync(filePath);
    const arrayBuffer = buffer.buffer.slice(
      buffer.byteOffset,
      buffer.byteOffset + buffer.byteLength
    ) as ArrayBuffer;

    const text = await extractPdfTextFromBuffer(arrayBuffer);
    expect(text).toContain('Hello web search pdf text extraction');

    const truncated = await extractPdfTextFromBuffer(arrayBuffer, 10);
    expect(truncated.length).toBeLessThanOrEqual(10);
  });

  it('非法字节返回空串而不抛错', async () => {
    const invalid = new TextEncoder().encode('not a pdf').buffer;
    expect(await extractPdfTextFromBuffer(invalid)).toBe('');
  });
});
