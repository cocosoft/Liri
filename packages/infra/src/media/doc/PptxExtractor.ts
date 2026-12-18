// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * PPTX 文本抽取器（2026-12-13，方案 D-2 第 4 步）
 *
 * PPTX = zip 容器 + 每页一张 `ppt/slides/slideN.xml`（DrawingML）。
 * 文本在 `<a:t>...</a:t>` 里，**同一段**会被拆成多个 run（断行/样式切换），
 * 因此必须按 `<a:p>` 分段后再拼接，否则中文会被拆成逐字换行。
 *
 * ## 边界（如实）
 * - 只取**幻灯片正文**，不含备注（`ppt/notesSlides`）与母版；
 * - 只取文本层：图形/图片里的文字需要 OCR，交给上层判定（本抽取器不猜）；
 * - `slideN.xml` 的 N 与放映顺序未必一致（自定义放映序存在 `presentation.xml`），
 *   这里按 **N 升序**，与 PowerPoint 默认顺序一致。
 */
import { readFile } from 'fs/promises';
import { buildPagedDocument } from './pages';
import type { DocumentExtractor, ExtractedDocument } from './types';
import { decodeXmlEntities, stripXmlComments } from './xmlText';
import { ZipArchive } from './zipArchive';

/** 幻灯片正文条目：`ppt/slides/slideN.xml` */
export const PPTX_SLIDE_ENTRY = /^ppt\/slides\/slide(\d+)\.xml$/i;

/**
 * 解析单页幻灯片 XML 为纯文本（纯函数，供单测）。
 *
 * 段落之间以 `\n` 分隔；空段落（仅含占位符，无 `<a:t>`）不产出空行。
 */
export function extractSlideText(xml: string): string {
  const clean = stripXmlComments(xml);
  const paragraphs: string[] = [];
  const paragraphPattern = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
  let paragraph: RegExpExecArray | null;
  while ((paragraph = paragraphPattern.exec(clean)) !== null) {
    const runs: string[] = [];
    const runPattern = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let run: RegExpExecArray | null;
    while ((run = runPattern.exec(paragraph[1])) !== null) {
      runs.push(decodeXmlEntities(run[1]));
    }
    if (runs.length > 0) paragraphs.push(runs.join(''));
  }
  return paragraphs.join('\n').trim();
}

export class PptxExtractor implements DocumentExtractor {
  readonly extensions = ['.pptx'];

  async extract(path: string): Promise<ExtractedDocument> {
    const zip = ZipArchive.open(await readFile(path));
    const slides = zip
      .names()
      .map((name) => ({ name, matched: PPTX_SLIDE_ENTRY.exec(name) }))
      .filter(
        (item): item is { name: string; matched: RegExpExecArray } =>
          item.matched !== null
      )
      .sort((a, b) => Number(a.matched[1]) - Number(b.matched[1]));

    if (slides.length === 0) {
      throw new Error(
        `不是有效的 PPTX：${path} 内未找到 ppt/slides/slideN.xml（可能是 .ppt 旧格式或加密文档）`
      );
    }

    const pagesText = slides.map((slide) =>
      extractSlideText(zip.readText(slide.name))
    );
    return buildPagedDocument(path, '.pptx', pagesText);
  }
}
