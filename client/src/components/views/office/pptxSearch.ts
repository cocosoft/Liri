/**
 * PPTX 幻灯片文本搜索辅助：
 * - `extractSlideTexts`：从渲染后的 SVG 字符串提取可搜索文本；
 * - `collectPptxMatchSlides`：按匹配顺序返回命中所在幻灯片下标（重复出现按多次计）；
 * - `countMatchesBySlide`：统计每页命中数，用于缩略图角标。
 */
import {
  findMatchRanges,
  type SearchMatchOptions,
} from "../../ChatArea/pdfSearch";

export function extractSlideTexts(slides: string[]): string[] {
  return slides.map((svg) =>
    svg
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      // 标签替换为空格：避免相邻 text/tspan/div 文本拼接后丧失词边界
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

export function collectPptxMatchSlides(
  slideTexts: string[],
  query: string,
  options?: SearchMatchOptions,
): number[] {
  const slides: number[] = [];
  slideTexts.forEach((text, slideIndex) => {
    const count = findMatchRanges(text, query, options).length;
    for (let i = 0; i < count; i += 1) slides.push(slideIndex);
  });
  return slides;
}

export function countMatchesBySlide(
  matchSlides: number[],
  slideCount: number,
): number[] {
  const counts = Array.from({ length: slideCount }, () => 0);
  for (const slideIndex of matchSlides) {
    if (slideIndex >= 0 && slideIndex < slideCount) counts[slideIndex] += 1;
  }
  return counts;
}
