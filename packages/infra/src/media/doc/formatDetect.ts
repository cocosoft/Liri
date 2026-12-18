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
 * 文档格式检测（2026-12-18，T-02：自 `DocInspectTool.ts` 下沉到 infra）
 *
 * 为什么在 infra：`doc_inspect`（tool-media）与 `file_read` / `file_convert`（tool-workspace /
 * tool-office）必须对同一文件给出**同一份**格式判定（方案 D-12）；检测是纯函数，
 * 放在 infra 可被三层共用，避免各自复制一份后漂移。
 *
 * 判据：**魔数优先**（扩展名会被改名/伪造）；魔数为 ZIP 时先用扩展名给出结论，
 * 扩展名不可信时由调用方用 {@link classifyZipEntries} 读容器内条目再定。
 */

/** 内容格式。无法识别时取 `unrecognized`（不是状态机词汇 `unknown`） */
export type DocFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'ofd'
  | 'wps'
  | 'unrecognized';

export type DocContainer = 'ooxml' | 'pdf' | 'ofd' | 'binary';

export interface DocFormatDetection {
  format: DocFormat;
  container: DocContainer;
}

/** 格式检测的头部字节数（PDF `%PDF-` 5 字节、ZIP 4 字节、OLE 8 字节足够） */
export const DEFAULT_PROBE_BYTES = 16;

export const DOC_PDF_MAGIC = Buffer.from('%PDF-', 'latin1');
export const DOC_ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
export const OLE_MAGIC = Buffer.from([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
]);

/** 扩展名 → zip 容器内的格式（仅用于魔数为 ZIP 时的快速结论） */
const ZIP_EXT_FORMATS: ReadonlyMap<string, DocFormat> = new Map([
  ['.docx', 'docx'],
  ['.xlsx', 'xlsx'],
  ['.pptx', 'pptx'],
  ['.ofd', 'ofd'],
]);

function startsWithMagic(head: Buffer, magic: Buffer): boolean {
  return (
    head.length >= magic.length && head.subarray(0, magic.length).equals(magic)
  );
}

function zipDetection(format: DocFormat): DocFormatDetection {
  return { format, container: format === 'ofd' ? 'ofd' : 'ooxml' };
}

/**
 * 按扩展名 + 头部魔数判定格式（纯函数，供单测）。
 */
export function detectDocFormat(
  ext: string,
  head: Buffer
): DocFormatDetection {
  const lower = ext.toLowerCase();
  const extFormat = ZIP_EXT_FORMATS.get(lower);

  if (startsWithMagic(head, DOC_PDF_MAGIC)) {
    return { format: 'pdf', container: 'pdf' };
  }
  if (startsWithMagic(head, DOC_ZIP_MAGIC)) {
    return extFormat
      ? zipDetection(extFormat)
      : { format: 'unrecognized', container: 'ooxml' };
  }
  if (startsWithMagic(head, OLE_MAGIC)) {
    // `.xls` 虽为 OLE，但 SheetJS 可直接读 ⇒ 仍按可抽取处理（container 如实标 binary）
    if (lower === '.xls') return { format: 'xlsx', container: 'binary' };
    if (lower === '.wps') return { format: 'wps', container: 'binary' };
    return { format: 'unrecognized', container: 'binary' };
  }

  // 头部不足以判定（空文件 / 未知二进制）：只按扩展名给结论，不猜内容
  if (lower === '.pdf') return { format: 'pdf', container: 'pdf' };
  if (extFormat) return zipDetection(extFormat);
  if (lower === '.xls') return { format: 'xlsx', container: 'binary' };
  if (lower === '.wps') return { format: 'wps', container: 'binary' };
  return { format: 'unrecognized', container: 'binary' };
}

/** 按 zip 条目名判定容器内的文档格式（纯函数，供单测） */
export function classifyZipEntries(
  names: readonly string[]
): DocFormatDetection {
  if (names.some((name) => /(^|\/)Pages\/[^/]+\/Content\.xml$/i.test(name))) {
    return { format: 'ofd', container: 'ofd' };
  }
  if (names.some((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))) {
    return { format: 'pptx', container: 'ooxml' };
  }
  if (names.some((name) => /^word\/document\.xml$/i.test(name))) {
    return { format: 'docx', container: 'ooxml' };
  }
  if (names.some((name) => /^xl\/workbook\.xml$/i.test(name))) {
    return { format: 'xlsx', container: 'ooxml' };
  }
  return { format: 'unrecognized', container: 'ooxml' };
}
