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
 * OFD 文本抽取器（2026-12-13，方案 D-2 第 4 步）
 *
 * OFD（Open Fixed-layout Document，国标版式文档）= zip 容器 + XML 版式：
 * ```
 * OFD.xml
 * Doc_0/Document.xml
 * Doc_0/Pages/Page_0/Content.xml   ← 每页一个，文本在 <ofd:TextCode> 里
 * ```
 * 与 PDF 不同，OFD 的文本**本来就是结构化 XML 节点**，无需解析字体编码，
 * 因此只要按页取出 `TextCode` 即可，不需要 cMap 一类的补充数据。
 *
 * ## 边界（如实）
 * - **扫描型 OFD**（整页只有图片，无 `TextCode`）⇒ 该页文本为空串，
 *   由上层按 `needsOcr` 判定后走 OCR/视觉，本抽取器不擅自拉起外部进程；
 * - 不解析 `Doc_N` 的阅读顺序声明（多文档包按目录名自然序拼接）；
 * - 不处理加密 OFD（解析失败即抛错，不返回空文档）。
 */
import { readFile } from 'fs/promises';
import { buildPagedDocument } from './pages';
import type { DocumentExtractor, ExtractedDocument } from './types';
import { decodeXmlEntities, stripXmlComments } from './xmlText';
import { ZipArchive } from './zipArchive';

/** 页内容条目：`<任意前缀>/Pages/<页目录>/Content.xml` */
const PAGE_CONTENT_ENTRY = /(?:^|\/)Pages\/([^/]+)\/Content\.xml$/i;

/**
 * 从页目录名里取排序序号（`Page_0` / `Page3` / `0` 都能取到）；
 * 取不到时返回 `Number.MAX_SAFE_INTEGER`，让它排在同页序号之后（按名兜底排序）。
 */
function pageIndex(dirName: string): number {
  const digits = /(\d+)/.exec(dirName);
  return digits ? Number(digits[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * 解析单页 `Content.xml` 为纯文本（纯函数，供单测）。
 *
 * `TextCode` 一行一个（OFD 里每个文本对象独立），按文档出现顺序拼接；
 * 命名空间前缀不固定，因此标签匹配容忍任意前缀。
 */
export function extractOfdPageText(xml: string): string {
  const clean = stripXmlComments(xml);
  const pattern =
    /<(?:[\w.-]+:)?TextCode\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?TextCode>/g;
  const lines: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(clean)) !== null) {
    const text = decodeXmlEntities(match[1]).trim();
    if (text.length > 0) lines.push(text);
  }
  return lines.join('\n').trim();
}

export class OfdExtractor implements DocumentExtractor {
  readonly extensions = ['.ofd'];

  async extract(path: string): Promise<ExtractedDocument> {
    const zip = ZipArchive.open(await readFile(path));
    const pages = zip
      .names()
      .map((name) => ({ name, matched: PAGE_CONTENT_ENTRY.exec(name) }))
      .filter(
        (item): item is { name: string; matched: RegExpExecArray } =>
          item.matched !== null
      )
      .sort(
        (a, b) =>
          pageIndex(a.matched[1]) - pageIndex(b.matched[1]) ||
          a.name.localeCompare(b.name)
      );

    if (pages.length === 0) {
      throw new Error(
        `不是有效的 OFD：${path} 内未找到 Pages/<页>/Content.xml（可能是加密或非标版式文档）`
      );
    }

    const pagesText = pages.map((page) =>
      extractOfdPageText(zip.readText(page.name))
    );
    return buildPagedDocument(path, '.ofd', pagesText);
  }
}
