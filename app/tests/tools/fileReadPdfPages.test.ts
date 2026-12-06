// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：`file_read` 的 PDF 页码解析。
 *
 * 现场：模型读 458 页 PDF 只能按行 offset 盲探，最终退回 bash+python 提取全文。
 * 本文件钉住 page/pageRange 的解析与越界行为（纯函数，不依赖 pdfjs）。
 */
import { describe, expect, it } from 'bun:test';
import { resolvePdfPageRange } from '../../src/tools/FileReadTool/FileReadTool';

describe('resolvePdfPageRange：PDF 页码/范围解析', () => {
  it('单页 page / pageRange', () => {
    expect(resolvePdfPageRange(100, 3)).toEqual({ start: 3, end: 3 });
    expect(resolvePdfPageRange(100, undefined, '3')).toEqual({
      start: 3,
      end: 3,
    });
  });

  it('区间 3-5 / 5-（到末页）/ -3（从第 1 页）', () => {
    expect(resolvePdfPageRange(100, undefined, '3-5')).toEqual({
      start: 3,
      end: 5,
    });
    expect(resolvePdfPageRange(100, undefined, '96-')).toEqual({
      start: 96,
      end: 100,
    });
    expect(resolvePdfPageRange(100, undefined, '-3')).toEqual({
      start: 1,
      end: 3,
    });
  });

  it('pageRange 优先于 page', () => {
    expect(resolvePdfPageRange(100, 9, '3-5')).toEqual({ start: 3, end: 5 });
  });

  it('非法 / 越界 / 倒置 ⇒ 可行动 error（不静默截断）', () => {
    expect(resolvePdfPageRange(100, undefined, 'abc')).toHaveProperty('error');
    expect(resolvePdfPageRange(100, 0)).toHaveProperty('error');
    expect(resolvePdfPageRange(100, 101)).toHaveProperty('error');
    expect(resolvePdfPageRange(100, undefined, '5-3')).toHaveProperty('error');
    expect(resolvePdfPageRange(100, undefined, '90-101')).toHaveProperty(
      'error'
    );
    expect(resolvePdfPageRange(0, 1)).toHaveProperty('error');
  });
});
