/**
 * pdfjs 运行时加载唯一入口回归（2026-12-21，Phase 4）。
 *
 * `PdfTextLayer`（文本层）与 `PdfPageExtractor`（页渲染回退）共用同一加载结果。
 */
import { describe, expect, it } from 'bun:test';
import {
  loadPdfjsLegacyRuntime,
  resolvePdfjsWorkerPath,
} from '@openliri/infra/media/pdf/pdfjsRuntime';

describe('pdfjsRuntime · 唯一加载入口', () => {
  it('返回可用的 pdfjs legacy 运行时（getDocument / OPS / GlobalWorkerOptions）', () => {
    const runtime = loadPdfjsLegacyRuntime();
    expect(typeof runtime.getDocument).toBe('function');
    expect(runtime.OPS).toBeTruthy();
    expect(runtime.GlobalWorkerOptions).toBeTruthy();
    expect(loadPdfjsLegacyRuntime()).toBe(runtime);
  });

  it('解析到 pdf.worker.mjs 路径', () => {
    const workerPath = resolvePdfjsWorkerPath();
    expect(workerPath).toBeTruthy();
    expect(workerPath?.replace(/\\/g, '/')).toContain(
      'pdfjs-dist/legacy/build/pdf.worker.mjs'
    );
  });
});
