import { describe, expect, it } from "vitest";
import {
  collectPptxMatchSlides,
  countMatchesBySlide,
  extractSlideTexts,
  highlightSlideSvg,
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

  it("高亮当前页 SVG 的命中文本（SVG text 用 tspan，foreignObject 用 mark）", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>Hello World</text></svg>';
    const highlighted = highlightSlideSvg(svg, "world");
    expect(highlighted).toContain("pptx-search-mark");
    expect(highlighted).toContain(">World</tspan>");
    expect(highlighted).toContain("Hello ");
    expect(highlightSlideSvg(svg, "   ")).toBe(svg);

    const htmlSvg =
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">Find me</div></foreignObject></svg>';
    const htmlHighlighted = highlightSlideSvg(htmlSvg, "me");
    expect(htmlHighlighted).toContain("<mark");
    expect(htmlHighlighted).toContain("me</mark>");
  });

  it("真实 SVG 含 &nbsp; 实体与 title 时仍能高亮可见文本", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Find me</title>' +
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span>指标&nbsp;中心</span></div></foreignObject></svg>';
    expect(extractSlideTexts([svg])[0]).not.toContain("Find me");
    const highlighted = highlightSlideSvg(svg, "指标");
    expect(highlighted).toContain("<mark");
    expect(highlighted).toContain("指标</mark>");
  });

  it("高亮当前命中项（activeOccurrence）与普通命中项区分", () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>Hi Hi</text></svg>';
    const marks = (output: string) => {
      const doc = new DOMParser().parseFromString(output, "image/svg+xml");
      return Array.from(doc.querySelectorAll(".pptx-search-mark")).map((el) => ({
        text: el.textContent,
        active: el.classList.contains("pptx-search-mark-active"),
      }));
    };
    expect(marks(highlightSlideSvg(svg, "Hi", undefined, 0))).toEqual([
      { text: "Hi", active: true },
      { text: "Hi", active: false },
    ]);
    expect(marks(highlightSlideSvg(svg, "Hi", undefined, 1))).toEqual([
      { text: "Hi", active: false },
      { text: "Hi", active: true },
    ]);
    expect(marks(highlightSlideSvg(svg, "Hi", undefined, -1))).toEqual([
      { text: "Hi", active: false },
      { text: "Hi", active: false },
    ]);
  });
});
