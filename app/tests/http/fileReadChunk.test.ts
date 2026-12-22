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
 * 大文本分页读取（readUtf8Chunk）：验证分块在 UTF-8 字符边界截断，
 * 逐块拼接后与原文完全一致，且 nextOffset 单调推进直至文件末尾。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readUtf8Chunk } from '../../src/infrastructure/http/handlers/file-read-chunk';

const tempFiles: string[] = [];

function writeTemp(content: string): string {
  const filePath = path.join(
    os.tmpdir(),
    `pyapp-file-read-chunk-${process.pid}-${Date.now()}-${tempFiles.length}.txt`
  );
  fs.writeFileSync(filePath, content, 'utf8');
  tempFiles.push(filePath);
  return filePath;
}

afterEach(() => {
  for (const filePath of tempFiles.splice(0, tempFiles.length)) {
    fs.rmSync(filePath, { force: true });
  }
});

describe('readUtf8Chunk — 大文本分页读取', () => {
  it('小块分页拼接后与原文完全一致（含 CJK 与 emoji 多字节字符）', () => {
    const original = '第一行 hello\n第二行 世界 🎉\n' + '中文内容'.repeat(200);
    const filePath = writeTemp(original);
    const size = fs.statSync(filePath).size;

    let offset = 0;
    let joined = '';
    let guard = 0;
    while (guard < 500) {
      guard += 1;
      const chunk = readUtf8Chunk(filePath, offset, 7, size);
      joined += chunk.content;
      expect(chunk.nextOffset).toBeGreaterThan(offset);
      offset = chunk.nextOffset;
      if (!chunk.truncated) break;
    }

    expect(joined).toBe(original);
    expect(offset).toBe(size);
    expect(guard).toBeLessThan(500);
  });

  it('offset 等于文件大小时返回空内容且不再截断', () => {
    const filePath = writeTemp('small file');
    const size = fs.statSync(filePath).size;
    const chunk = readUtf8Chunk(filePath, size, 1024, size);
    expect(chunk).toEqual({
      content: '',
      nextOffset: size,
      truncated: false,
    });
  });

  it('单次读取足以覆盖整个文件时 truncated 为 false', () => {
    const original = '完整内容';
    const filePath = writeTemp(original);
    const chunk = readUtf8Chunk(filePath, 0, 1024);
    expect(chunk.content).toBe(original);
    expect(chunk.truncated).toBe(false);
  });
});
