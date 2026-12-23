/**
 * PPTX 幻灯片元信息提取（客户端只读）：按 presentation.xml 顺序标记隐藏页（p:sld show="0"）。
 */
import { strFromU8, unzipSync } from "fflate";
import { orderedSlidePaths } from "./pptxNotes";

const HIDDEN_SLIDE_PATTERN = /<(?:[\w-]+:)?sld\b[^>]*\bshow="(?:0|false)"/i;

export function extractPptxHiddenSlides(input: ArrayBuffer): boolean[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(input));
  } catch {
    // @ignore-catch — 非 zip/损坏文件没有幻灯片元信息
    return [];
  }
  return orderedSlidePaths(files).map((slidePath) => {
    const bytes = files[slidePath];
    if (!bytes) return false;
    return HIDDEN_SLIDE_PATTERN.test(strFromU8(bytes));
  });
}
