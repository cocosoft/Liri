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
 * 从字节偏移处读取一段并在 UTF-8 字符边界截断，保证分块拼接后与原文一致。
 */

import fs from 'fs';

export interface FileReadChunk {
  content: string;
  /** 下一块的字节偏移（读取完整文件时等于文件大小） */
  nextOffset: number;
  /** 是否还有未读内容 */
  truncated: boolean;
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

/** 从文件 offset 起读取至多 maxBytes 字节并解码为文本 */
export function readUtf8Chunk(
  filePath: string,
  offset: number,
  maxBytes: number,
  fileSize?: number
): FileReadChunk {
  const size = fileSize ?? fs.statSync(filePath).size;
  const startOffset = Math.max(0, Math.min(offset, size));
  const want = Math.min(Math.max(0, maxBytes), size - startOffset);
  if (want <= 0) {
    return { content: '', nextOffset: startOffset, truncated: false };
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(want);
    const bytesRead = fs.readSync(fd, buffer, 0, want, startOffset);
    const hasMore = startOffset + bytesRead < size;
    const end = hasMore ? trimIncompleteUtf8Tail(buffer, bytesRead) : bytesRead;
    let begin = 0;
    while (begin < end && (buffer[begin]! & 0xc0) === 0x80) begin += 1;
    const content = buffer.toString('utf-8', begin, end);
    const nextOffset = startOffset + end;
    return {
      content,
      nextOffset,
      truncated: nextOffset < size,
    };
  } finally {
    fs.closeSync(fd);
  }
}
