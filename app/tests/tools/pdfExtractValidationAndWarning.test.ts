/**
 * media_pdf_extract 参数校验与 auto 告警归因回归
 * （issue #2373 / #2374）。
 */
import { describe, expect, it } from 'bun:test';
import {
  buildAutoSparseFallbackWarning,
  createPdfExtractTool,
} from '@openliri/tool-media';

describe('media_pdf_extract 参数校验（issue #2373）', () => {
  it('非法 format/dpi 在读取渲染前失败；合法参数不报参数错误', async () => {
    const tool = createPdfExtractTool();
    for (const format of ['gif', 'webp', 'bad']) {
      const r = await tool.execute(
        { input: 'C:/not/needed.pdf', mode: 'render', format },
        {} as never
      );
      expect(r.status).toBe('failure');
      expect(String(r.error)).toMatch(/format|Unsupported/i);
    }
    for (const dpi of [Number.NaN, Infinity, -1, 0, 100000, 71, 301]) {
      const r = await tool.execute(
        { input: 'C:/not/needed.pdf', mode: 'render', dpi },
        {} as never
      );
      expect(r.status).toBe('failure');
      expect(String(r.error)).toMatch(/dpi/i);
    }
    const missing = await tool.execute(
      {
        input: 'C:/not/needed.pdf',
        mode: 'render',
        format: 'PNG',
        dpi: 150,
      },
      {} as never
    );
    expect(missing.status).toBe('failure');
    expect(String(missing.error)).not.toMatch(/format|dpi/i);
  });
});

describe('auto 稀疏页告警归因（issue #2374）', () => {
  it('已尝试云端失败时不称未外传且不再建议开启；未开启时保留原指导', () => {
    const cloudTried = buildAutoSparseFallbackWarning({
      pageNumber: 2,
      pdfPath: 'a.pdf',
      cloudVisionEnabled: true,
      cloudError: 'cloud timeout',
    });
    expect(cloudTried).toContain('cloud timeout');
    expect(cloudTried).toContain('已尝试云端视觉');
    expect(cloudTried).not.toContain('未外传云端');
    expect(cloudTried).not.toContain('显式传 allowCloudUpload=true');

    const localOnly = buildAutoSparseFallbackWarning({
      pageNumber: 2,
      pdfPath: 'a.pdf',
      cloudVisionEnabled: false,
    });
    expect(localOnly).toContain('未外传云端');
    expect(localOnly).toContain('allowCloudUpload=true');
  });
});
