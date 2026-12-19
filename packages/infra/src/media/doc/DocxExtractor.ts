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
 * DOCX 文本抽取器（mammoth，纯 JS、Bun 兼容）
 *
 * 2026-12-13 自 `@openliri/knowledge` 下沉到 infra（方案 D-2）：
 * 让 tool-media / tool-office 复用同一实现，避免 `tool-* → knowledge` 反向依赖。
 *
 * 2026-12-18（T-02 / D-1）：同一抽取器同时产出 `text`（知识摄取/覆盖率，mammoth raw text）
 * 与 `markdown`（mammoth HTML → 零依赖 htmlToMarkdown，保留标题/表格），
 * `file_read(.docx)` 不再依赖 tool-office 的旧 `DocxConverter`。
 *
 * 2026-12-19（OFF-19）：原先 `extractRawText` + `convertToHtml` 各解析一次 docx（双解析）；
 * 现改为单次 `convertToHtml`，在 `transformDocument` 钩子里按 mammoth 相同规则产出 raw text。
 */
import { convertToHtml } from 'mammoth';
import { htmlToMarkdown } from './htmlMarkdown';
import type { ExtractedDocument, DocumentExtractor } from './types';

type MammothInput = Parameters<typeof convertToHtml>[0];

/** mammoth 文档树节点（只声明 raw text 提取所需字段） */
interface MammothElement {
  type?: string;
  value?: string;
  children?: MammothElement[];
}

/** 与 mammoth.extractRawText 等价的纯文本提取（段落间空行、tab 保留） */
function elementToRawText(element: MammothElement | undefined): string {
  if (!element) return '';
  if (element.type === 'text') return element.value ?? '';
  if (element.type === 'tab') return '\t';
  const children = (element.children ?? []).map(elementToRawText).join('');
  return element.type === 'paragraph' ? `${children}\n\n` : children;
}

async function extractDocxData(
  input: MammothInput
): Promise<{ text: string; markdown: string }> {
  let text = '';
  const html = await convertToHtml(input, {
    transformDocument: (document: MammothElement) => {
      text = elementToRawText(document).trim();
      return document;
    },
  });
  const markdown = htmlToMarkdown(html.value ?? '').trim() || text;
  return { text, markdown };
}

/** buffer 级统一抽取（供旧 DocxConverter 收敛复用，避免 mammoth 双轨）。 */
export async function extractDocxMarkdown(
  buffer: Buffer
): Promise<{ text: string; markdown: string }> {
  return extractDocxData({ buffer });
}

export class DocxExtractor implements DocumentExtractor {
  readonly extensions = ['.docx'];

  async extract(path: string): Promise<ExtractedDocument> {
    const data = await extractDocxData({ path });
    return {
      path,
      ext: '.docx',
      text: data.text,
      markdown: data.markdown,
      meta: { charCount: data.text.length },
      locators: [],
    };
  }
}
