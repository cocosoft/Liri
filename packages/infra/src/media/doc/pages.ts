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
 * 分页文档 IR 组装（2026-12-13）
 *
 * PDF / PPTX / OFD 都是「按页给文本」的格式，locators 的行区间算法必须一致，
 * 否则同一份内容经不同抽取器进入知识库后，证据回链（K4）会给出不同的页码定位。
 */
import type { ExtractedDocument } from './types';

/** 页间分隔符占用 2 行（`\n\n`） */
const PAGE_SEPARATOR_LINES = 2;

/**
 * 把逐页文本组装为文档 IR。
 *
 * locators 语义：`lineStart/lineEnd` 是**全文**行号（从 1 起），`page` 从 1 起；
 * 页与页之间以 `\n\n` 连接，因此下一页首行 = 上一页末行 + 3。
 */
export function buildPagedDocument(
  path: string,
  ext: string,
  pagesText: readonly string[]
): ExtractedDocument {
  const locators: ExtractedDocument['locators'] = [];
  let lineAcc = 1;
  for (let i = 0; i < pagesText.length; i++) {
    const lineCount = pagesText[i].length ? pagesText[i].split('\n').length : 0;
    locators.push({
      lineStart: lineAcc,
      lineEnd: lineCount > 0 ? lineAcc + lineCount - 1 : lineAcc,
      page: i + 1,
    });
    lineAcc +=
      lineCount + (i < pagesText.length - 1 ? PAGE_SEPARATOR_LINES : 0);
  }

  const text = pagesText.join('\n\n');
  return {
    path,
    ext,
    text,
    pagesText: [...pagesText],
    locators,
    meta: { pageCount: pagesText.length, charCount: text.length },
  };
}
