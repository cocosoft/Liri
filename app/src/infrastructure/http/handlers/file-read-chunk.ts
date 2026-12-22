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
 * 大文本预览的分页读取辅助：
 * - 通过 BOM 识别 UTF-8 / UTF-16LE / UTF-16BE 文本并跳过 BOM；
 * - 分块在字符边界截断（UTF-8 多字节 / UTF-16 代理对），保证拼接后与原文一致。
 */

import fs from 'fs';

export interface FileReadChunk {
  content: string;
  /** 下一块的字节偏移（读取完整文件时等于文件有效末尾） */
  nextOffset: number;
  /** 是否还有未读内容 */
  truncated: boolean;
}

type TextEncoding = 'utf8' | 'utf16le' | 'utf16be';

interface EncodingInfo {
  encoding: TextEncoding;
  /** 文件起始 BOM 字节数（无 BOM 为 0） */
  bomBytes: number;
}

/** 通过文件头 BOM 判断文本编码 */
function detectEncoding(header: Buffer, bytesRead: number): EncodingInfo {
  if (
    bytesRead >= 3 &&
    header[0] === 0xef &&
    header[1] === 0xbb &&
    header[2] === 0xbf
  ) {
    return { encoding: 'utf8', bomBytes: 3 };
  }
  if (bytesRead >= 2 && header[0] === 0xff && header[1] === 0xfe) {
    return { encoding: 'utf16le', bomBytes: 2 };
  }
  if (bytesRead >= 2 && header[0] === 0xfe && header[1] === 0xff) {
    return { encoding: 'utf16be', bomBytes: 2 };
  }
  return { encoding: 'utf8', bomBytes: 0 };
}

/**
 * 去掉末尾被截断的不完整 UTF-8 序列，返回可安全解码的字节长度。
 * 调用前提：chunk 之后仍有更多字节（截断只可能发生在块尾）。
 */
export function trimIncompleteUtf8Tail(buffer: Buffer, length: number): number {
  let end = length;
  let continuation = 0;
  while (end > 0 && continuation < 3 && (buffer[end - 1]! & 0xc0) === 0x80) {
    end -= 1;
    continuation += 1;
  }
  if (end === 0) return length;
  const lead = buffer[end - 1]!;
  let expected = 1;
  if ((lead & 0x80) === 0) expected = 1;
  else if ((lead & 0xe0) === 0xc0) expected = 2;
  else if ((lead & 0xf0) === 0xe0) expected = 3;
  else if ((lead & 0xf8) === 0xf0) expected = 4;
  const available = length - (end - 1);
  return available >= expected ? length : end - 1;
}

/** 去掉尾部被截断的 UTF-16 代理对（高代理单独留在块尾时），返回字节长度 */
function trimIncompleteUtf16Tail(
  buffer: Buffer,
  begin: number,
  end: number,
  encoding: TextEncoding
): number {
  if (end - begin < 2) return end;
  const unit =
    encoding === 'utf16le'
      ? buffer[end - 2]! | (buffer[end - 1]! << 8)
      : (buffer[end - 2]! << 8) | buffer[end - 1]!;
  // 0xD800–0xDBFF 为高代理，需要紧跟低代理才算完整字符
  return unit >= 0xd800 && unit <= 0xdbff ? end - 2 : end;
}

/** UTF-16BE 解码：按双字节交换为 LE 后复用 Node 的 utf16le 解码 */
function decodeUtf16Be(buffer: Buffer, begin: number, end: number): string {
  const length = end - begin;
  const swapped = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 2) {
    swapped[i] = buffer[begin + i + 1]!;
    swapped[i + 1] = buffer[begin + i]!;
  }
  return swapped.toString('utf16le');
}

/** 从文件 offset 起读取至多 maxBytes 字节并解码为文本 */
export function readTextChunk(
  filePath: string,
  offset: number,
  maxBytes: number,
  fileSize?: number
): FileReadChunk {
  const size = fileSize ?? fs.statSync(filePath).size;
  const header = Buffer.alloc(3);
  const fd = fs.openSync(filePath, 'r');
  try {
    const headerBytes = fs.readSync(fd, header, 0, 3, 0);
    const { encoding, bomBytes } = detectEncoding(header, headerBytes);
    // UTF-16 有效数据按 2 字节对齐，忽略文件末尾落单的半个码元
    const effectiveSize =
      encoding === 'utf8'
        ? size
        : bomBytes + Math.floor(Math.max(0, size - bomBytes) / 2) * 2;
    const dataStart = Math.min(bomBytes, effectiveSize);
    let startOffset = Math.max(offset, dataStart);
    startOffset = Math.min(startOffset, effectiveSize);
    if (encoding !== 'utf8' && (startOffset - dataStart) % 2 !== 0) {
      startOffset += 1;
    }
    let want = Math.min(Math.max(0, maxBytes), effectiveSize - startOffset);
    if (encoding !== 'utf8') want -= want % 2;
    if (want <= 0) {
      return { content: '', nextOffset: startOffset, truncated: false };
    }

    const buffer = Buffer.alloc(want);
    const bytesRead = fs.readSync(fd, buffer, 0, want, startOffset);
    const hasMore = startOffset + bytesRead < effectiveSize;
    let content: string;
    let end: number;
    if (encoding === 'utf8') {
      end = hasMore ? trimIncompleteUtf8Tail(buffer, bytesRead) : bytesRead;
      let begin = 0;
      while (begin < end && (buffer[begin]! & 0xc0) === 0x80) begin += 1;
      content = buffer.toString('utf-8', begin, end);
    } else {
      end =
        hasMore && bytesRead % 2 === 0
          ? trimIncompleteUtf16Tail(buffer, 0, bytesRead, encoding)
          : bytesRead - (bytesRead % 2);
      content =
        encoding === 'utf16le'
          ? buffer.toString('utf16le', 0, end)
          : decodeUtf16Be(buffer, 0, end);
    }
    const nextOffset = startOffset + end;
    return {
      content,
      nextOffset,
      truncated: nextOffset < effectiveSize,
    };
  } finally {
    fs.closeSync(fd);
  }
}
