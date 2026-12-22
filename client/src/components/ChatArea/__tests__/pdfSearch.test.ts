// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it } from "vitest";
import {
  applySearchHighlights,
  clearSearchHighlights,
  collectPdfSearchHits,
  findMatchOffsets,
  findMatchRanges,
  hasValidSearchPattern,
} from "../pdfSearch";

describe("findMatchOffsets / collectPdfSearchHits", () => {
  it("大小写不敏感、非重叠匹配，空查询不命中", () => {
    expect(findMatchOffsets("Hello hello HELLO", "hello")).toEqual([0, 6, 12]);
    expect(findMatchOffsets("aaaa", "aa")).toEqual([0, 2]);
    expect(findMatchOffsets("abc", "   ")).toEqual([]);
  });

  it("按页聚合命中并标注页码与页内序号（页码从 1 开始）", () => {
    expect(collectPdfSearchHits(["a b a", "none", "A once"], "a")).toEqual([
      { page: 1, occurrence: 0 },
      { page: 1, occurrence: 1 },
      { page: 3, occurrence: 0 },
    ]);
    expect(collectPdfSearchHits(["abc"], "")).toEqual([]);
  });

  it("支持区分大小写、全词与正则匹配（含非法正则处理）", () => {
    expect(
      findMatchOffsets("Hello hello HELLO", "hello", { caseSensitive: true }),
    ).toEqual([6]);
    expect(
      findMatchOffsets("foo bar foobar bar", "bar", { wholeWord: true }),
    ).toEqual([4, 15]);
    expect(
      findMatchOffsets("Ab ab AB", "ab", {
        regex: true,
        caseSensitive: true,
      }),
    ).toEqual([3]);
    expect(findMatchRanges("a1 b22 c333", "\\d+", { regex: true })).toEqual([
      { start: 1, end: 2 },
      { start: 4, end: 6 },
      { start: 8, end: 11 },
    ]);
    expect(findMatchRanges("abc", "(", { regex: true })).toEqual([]);
    expect(hasValidSearchPattern("(", { regex: true })).toBe(false);
    expect(hasValidSearchPattern("(", { regex: false })).toBe(true);
  });
});

describe("applySearchHighlights（文本层 mark 包裹）", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  function makeLayer(spans: string[]): HTMLDivElement {
    const div = document.createElement("div");
    for (const text of spans) {
      const span = document.createElement("span");
      span.textContent = text;
      div.appendChild(span);
    }
    document.body.appendChild(div);
    return div;
  }

  it("包裹全部命中并给当前命中加 active 类，清除后还原纯文本", () => {
    const layer = makeLayer(["Hello world, hello!"]);
    applySearchHighlights(layer, "hello", 1);

    const marks = Array.from(layer.querySelectorAll("mark.pdf-search-mark"));
    expect(marks.map((mark) => mark.textContent)).toEqual(["Hello", "hello"]);
    expect(marks[0]!.className).not.toContain("pdf-search-mark-active");
    expect(marks[1]!.className).toContain("pdf-search-mark-active");
    expect(layer.textContent).toBe("Hello world, hello!");

    clearSearchHighlights(layer);
    expect(layer.querySelectorAll("mark").length).toBe(0);
    expect(layer.textContent).toBe("Hello world, hello!");
    expect(layer.querySelectorAll("span").length).toBe(1);
  });

  it("跨 span 的命中按片段分别包裹，仍保留完整文本", () => {
    const layer = makeLayer(["foo ba", "r baz"]);
    applySearchHighlights(layer, "bar");
    const marks = Array.from(layer.querySelectorAll("mark.pdf-search-mark"));
    expect(marks.map((mark) => mark.textContent)).toEqual(["ba", "r"]);
    expect(layer.textContent).toBe("foo bar baz");
    clearSearchHighlights(layer);
    expect(layer.textContent).toBe("foo bar baz");
  });

  it("空查询或未命中时不留 mark", () => {
    const layer = makeLayer(["no match"]);
    applySearchHighlights(layer, "xyz");
    expect(layer.querySelectorAll("mark").length).toBe(0);
    applySearchHighlights(layer, "");
    expect(layer.querySelectorAll("mark").length).toBe(0);
  });

  it("正则匹配按实际命中长度包裹 mark", () => {
    const layer = makeLayer(["x", "a1 b22"]);
    applySearchHighlights(layer, "\\d+", 1, { regex: true });
    const marks = Array.from(layer.querySelectorAll("mark.pdf-search-mark"));
    expect(marks.map((mark) => mark.textContent)).toEqual(["1", "22"]);
    expect(marks[1]!.className).toContain("pdf-search-mark-active");
    expect(layer.textContent).toBe("xa1 b22");
  });
});
