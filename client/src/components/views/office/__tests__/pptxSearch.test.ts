import { describe, expect, it } from "vitest";
import {
  collectPptxMatchSlides,
  countMatchesBySlide,
  extractSlideTexts,
} from "../pptxSearch";

const slides = [
  '<svg xmlns="http://www.w3.org/2000/svg"><text>Hello World</text><text>hello again</text></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><text>Second page</text></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><text>HELLO final</text></svg>',
];

describe("pptxSearch 幻灯片搜索", () => {
  it("提取每页 SVG 文本，默认大小写不敏感匹配", () => {
    const texts = extractSlideTexts(slides);
    expect(texts[0]).toContain("Hello World");
    expect(texts[1]).toContain("Second page");
    const matchSlides = collectPptxMatchSlides(texts, "hello");
    expect(matchSlides).toEqual([0, 0, 2]);
    expect(countMatchesBySlide(matchSlides, texts.length)).toEqual([2, 0, 1]);
  });

  it("支持全词匹配与空查询", () => {
    const texts = extractSlideTexts(slides);
    expect(collectPptxMatchSlides(texts, "hello", { wholeWord: true })).toEqual([
      0, 0, 2,
    ]);
    expect(collectPptxMatchSlides(texts, "   ")).toEqual([]);
  });
});
