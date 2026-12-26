// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PDF 多页分析（2026-12-26）：
 * - normalizePdfPages 支持 page / pages、去重排序、最多 10 页与非法回退；
 * - tool params/output schema 暴露 pages / pdfPages / pdfFailedPages。
 */
import { describe, expect, it } from 'bun:test';
import {
  ImageAnalysisTool,
  MAX_PDF_PAGES,
  normalizePdfPages,
} from '@openliri/tool-media';

describe('PDF 多页参数归一化', () => {
  it('支持 page 与 pages 并去重排序', () => {
    expect(normalizePdfPages({ page: 2 })).toEqual([2]);
    expect(normalizePdfPages({ pages: ['3', 1, 2, 3] })).toEqual([1, 2, 3]);
    expect(normalizePdfPages({ pages: [5, 1], page: 9 })).toEqual([1, 5]);
  });

  it('支持范围字符串（1-3,5 / 逗号中文逗号）', () => {
    expect(normalizePdfPages({ pages: ['1-3', '5'] })).toEqual([
      1, 2, 3, 5,
    ]);
    expect(normalizePdfPages({ pages: ['1-3,5'] })).toEqual([1, 2, 3, 5]);
    expect(normalizePdfPages({ pages: ['1，2-3'] })).toEqual([1, 2, 3]);
    expect(normalizePdfPages({ pages: ['3-1', '0'] })).toEqual([1]);
  });

  it('非法值回退首页，超过上限截断', () => {
    expect(normalizePdfPages({})).toEqual([1]);
    expect(normalizePdfPages({ pages: [0, -1, 'x'] })).toEqual([1]);
    const many = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(normalizePdfPages({ pages: many })).toHaveLength(MAX_PDF_PAGES);
    expect(normalizePdfPages({ pages: many })).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it('工具 schema 暴露 pages 与多页输出字段', () => {
    const tool = new ImageAnalysisTool();
    expect(tool.params.find((p) => p.name === 'pages')?.type).toBe('array');
    const props = (
      tool.outputJsonSchema as {
        properties?: Record<string, unknown>;
      }
    ).properties;
    expect(props).toBeDefined();
    expect(props?.pdfPages).toBeDefined();
    expect(props?.pdfFailedPages).toBeDefined();
  });
});
