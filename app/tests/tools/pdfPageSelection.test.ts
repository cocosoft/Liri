// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13（方案C）：`media_pdf_extract` 的页码选择解析（纯函数）。
 *
 * 与 `FileReadTool.resolvePdfPageRange` 的单段语义保持一致，额外支持
 * `all` 与逗号并集；本文件钉住"解析失败必须可行动、不静默截断"。
 */
import { describe, expect, it } from 'bun:test';
import {
  groupContiguousPages,
  parsePdfPageSelection,
} from '@openliri/infra/media/pdf/PdfPageSelection';

describe('parsePdfPageSelection：页码选择', () => {
  it('all / * / 空 ⇒ 全部页', () => {
    expect(parsePdfPageSelection(undefined, 3)).toEqual({ pages: [1, 2, 3] });
    expect(parsePdfPageSelection('all', 3)).toEqual({ pages: [1, 2, 3] });
    expect(parsePdfPageSelection('ALL', 2)).toEqual({ pages: [1, 2] });
    expect(parsePdfPageSelection('*', 2)).toEqual({ pages: [1, 2] });
    expect(parsePdfPageSelection('', 2)).toEqual({ pages: [1, 2] });
  });

  it('单页 / 闭区间 / 到末页 / 从首页（与 file_read 同语义）', () => {
    expect(parsePdfPageSelection('3', 100)).toEqual({ pages: [3] });
    expect(parsePdfPageSelection('3-5', 100)).toEqual({ pages: [3, 4, 5] });
    expect(parsePdfPageSelection('98-', 100)).toEqual({
      pages: [98, 99, 100],
    });
    expect(parsePdfPageSelection('-3', 100)).toEqual({ pages: [1, 2, 3] });
  });

  it('逗号并集：升序去重', () => {
    expect(parsePdfPageSelection('1,4,7-9', 10)).toEqual({
      pages: [1, 4, 7, 8, 9],
    });
    expect(parsePdfPageSelection('5,5,3-4,4', 10)).toEqual({
      pages: [3, 4, 5],
    });
  });

  it('非法片段 / 越界 / 倒置 ⇒ 明确 error（整体不采纳）', () => {
    expect(parsePdfPageSelection('abc', 10)).toHaveProperty('error');
    expect(parsePdfPageSelection('1,abc', 10)).toHaveProperty('error');
    expect(parsePdfPageSelection('0', 10)).toHaveProperty('error');
    expect(parsePdfPageSelection('11', 10)).toHaveProperty('error');
    expect(parsePdfPageSelection('5-3', 10)).toHaveProperty('error');
    expect(parsePdfPageSelection('1', 0)).toHaveProperty('error');
  });
});

describe('groupContiguousPages：按连续段渲染（避免逐页起进程）', () => {
  it('切分连续区间', () => {
    expect(groupContiguousPages([1, 2, 3, 7, 9, 10])).toEqual([
      { start: 1, end: 3 },
      { start: 7, end: 7 },
      { start: 9, end: 10 },
    ]);
    expect(groupContiguousPages([])).toEqual([]);
  });
});
