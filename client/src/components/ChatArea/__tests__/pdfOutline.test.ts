// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it, vi } from "vitest";
import {
  flattenPdfOutline,
  pickActivePdfOutlineId,
  resolvePdfOutlineDestPage,
  type PdfDestResolver,
  type PdfOutlineNode,
} from "../pdfOutline";

describe("flattenPdfOutline（PDF 书签树拍平）", () => {
  it("深度优先展开层级、忽略空标题并生成顺序 id", () => {
    const tree: PdfOutlineNode[] = [
      {
        title: "第一章",
        dest: [0],
        items: [
          { title: "1.1 背景", dest: "sec1" },
          { title: "   ", dest: null },
        ],
      },
      { title: "第二章", dest: [{ num: 1, gen: 0 }] },
    ];
    expect(flattenPdfOutline(tree)).toEqual([
      { id: "pdf-outline-1", title: "第一章", depth: 0, dest: [0] },
      { id: "pdf-outline-2", title: "1.1 背景", depth: 1, dest: "sec1" },
      {
        id: "pdf-outline-3",
        title: "第二章",
        depth: 0,
        dest: [{ num: 1, gen: 0 }],
      },
    ]);
  });

  it("空大纲返回空列表", () => {
    expect(flattenPdfOutline([])).toEqual([]);
  });
});

describe("resolvePdfOutlineDestPage（书签目标 → 页码）", () => {
  const doc: PdfDestResolver = {
    getDestination: vi.fn(async (id: string) =>
      id === "sec1" ? [2, { name: "Fit" }] : null,
    ),
    getPageIndex: vi.fn(async (ref) => (ref.num === 5 ? 1 : 0)),
  };

  it("显式页码索引 / 页面引用 / 命名目标均解析为 1-based 页码", async () => {
    expect(await resolvePdfOutlineDestPage(doc, [0, { name: "Fit" }])).toBe(
      1,
    );
    expect(await resolvePdfOutlineDestPage(doc, "sec1")).toBe(3);
    expect(
      await resolvePdfOutlineDestPage(doc, [{ num: 5, gen: 0 }]),
    ).toBe(2);
  });

  it("缺失/非法目标返回 null", async () => {
    expect(await resolvePdfOutlineDestPage(doc, null)).toBeNull();
    expect(await resolvePdfOutlineDestPage(doc, "missing")).toBeNull();
    expect(await resolvePdfOutlineDestPage(doc, [Number.NaN])).toBeNull();
    expect(await resolvePdfOutlineDestPage(doc, [])).toBeNull();
  });
});

describe("pickActivePdfOutlineId（当前页 → 激活大纲项）", () => {
  const items = [
    { id: "pdf-outline-1" },
    { id: "pdf-outline-2" },
    { id: "pdf-outline-3" },
  ];
  const pages = {
    "pdf-outline-1": 1,
    "pdf-outline-2": 3,
    "pdf-outline-3": 5,
  };

  it("取 page <= currentPage 的最大页码项", () => {
    expect(pickActivePdfOutlineId(items, pages, 1)).toBe("pdf-outline-1");
    expect(pickActivePdfOutlineId(items, pages, 2)).toBe("pdf-outline-1");
    expect(pickActivePdfOutlineId(items, pages, 4)).toBe("pdf-outline-2");
    expect(pickActivePdfOutlineId(items, pages, 5)).toBe("pdf-outline-3");
    expect(pickActivePdfOutlineId(items, pages, 99)).toBe("pdf-outline-3");
  });

  it("当前页早于所有书签或无匹配时返回 null", () => {
    expect(pickActivePdfOutlineId(items, pages, 0)).toBeNull();
    expect(pickActivePdfOutlineId(items, {}, 2)).toBeNull();
  });
});
