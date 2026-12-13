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
 * XML 文本内容处理（2026-12-13）
 *
 * PPTX（DrawingML）与 OFD（TextCode）都只取「文本节点」，但两者规则不同：
 * - PPTX：`<a:t>` 需先按 `<a:p>` 分段（同一段里的多个 run 是断行/样式切分，不能当空行）；
 * - OFD：`<ofd:TextCode>` 一行一个，直接按出现顺序取。
 *
 * 这里只提供两者**共用**的部分：实体解码。结构化解析留在各自的抽取器里。
 */

/** 十进制 / 十六进制字符引用 */
const DECIMAL_ENTITY = /&#(\d+);/g;
const HEX_ENTITY = /&#x([0-9a-fA-F]+);/g;

/** 命名实体（只覆盖 XML 预定义 5 个 + 常见排版字符） */
const NAMED_ENTITIES: ReadonlyArray<[RegExp, string]> = [
  [/&lt;/g, '<'],
  [/&gt;/g, '>'],
  [/&quot;/g, '"'],
  [/&apos;/g, "'"],
  [/&nbsp;/g, ' '],
  // `&amp;` 必须最后处理，否则 `&amp;lt;` 会被二次解码成 `<`
  [/&amp;/g, '&'],
];

/** 解码 XML 实体（顺序敏感：`&amp;` 最后） */
export function decodeXmlEntities(input: string): string {
  let out = input.replace(DECIMAL_ENTITY, (_, code: string) =>
    String.fromCodePoint(Number(code))
  );
  out = out.replace(HEX_ENTITY, (_, code: string) =>
    String.fromCodePoint(Number.parseInt(code, 16))
  );
  for (const [pattern, replacement] of NAMED_ENTITIES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** 去除 XML 声明与注释（避免把注释里的示例文本当成正文） */
export function stripXmlComments(input: string): string {
  return input.replace(/<!--[\s\S]*?-->/g, '');
}
