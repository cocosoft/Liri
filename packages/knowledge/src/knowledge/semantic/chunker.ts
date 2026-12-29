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
 * 文档分块器 (Chunker)
 *
 * 基于行窗口的文档分块，语言无关，每个分块携带精确的 startLine/endLine。
 *
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type { Dirent, Stats } from 'fs';

/** 代码分块 */
export interface CodeChunk {
  /** 相对于索引根目录的路径，正斜杠 */
  path: string;
  /** 1-based，包含 */
  startLine: number;
  /** 1-based，包含 */
  endLine: number;
  /** 分块文本内容 */
  text: string;
  /** 前一个块的 ID（用于上下文富化） */
  preChunkId?: string;
  /** 后一个块的 ID（用于上下文富化） */
  nextChunkId?: string;
  /** 父块 ID（父子分块时，子块指向父块） */
  parentChunkId?: string;
  /** 标题上下文，如 "## 安装指南 > ### Docker 部署" */
  contextHeader?: string;
  /** KB-SEM（2026-08-27）：源文件修改时间（ms），用于增量构建判断文件是否变化 */
  mtimeMs?: number;
  /** R4（K4 剩余项）：原文分块页码定位——经 K1 locators 反查填充（1 起） */
  page?: number;
  /** R4：页码内唯一章节/sheet 名（PDF 页内唯一 heading；XLSX 表名） */
  section?: string;
  /** R4：表格定位（XLSX sheet/tableId） */
  tableId?: string;
}

/** 跳过原因 */
export type SkipReason =
  | 'defaultDir'
  | 'defaultFile'
  | 'binaryExt'
  | 'binaryContent'
  | 'tooLarge'
  | 'gitignore'
  | 'pattern'
  | 'readError';

/** 分块选项 */
export interface ChunkOptions {
  /** 每窗口行数，默认 60 */
  windowLines?: number;
  /** 连续窗口重叠行数，默认 12 */
  overlap?: number;
  /** 每个分块最大字符数，默认 4000 */
  maxChunkChars?: number;
  /** 跳过的文件扩展名集合 */
  skipExtensions?: Set<string>;
  /** 最大文件大小（字节），默认 1MB */
  maxFileSize?: number;
  /** 跳过回调 */
  onSkip?: (relPath: string, reason: SkipReason) => void;
  /** 是否使用自适应分块策略（标题感知），默认 true */
  useAutoChunk?: boolean;
}

import {
  DEFAULT_MAX_CHUNK_CHARS,
  chunkText,
  autoChunk,
} from './chunkStrategies';
export * from './chunkStrategies';

/** 默认忽略的目录 */
const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  '.cache',
  'target',
]);

/** 默认忽略的扩展名 */
const DEFAULT_IGNORE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.ico',
  '.svg',
  '.mp3',
  '.mp4',
  '.avi',
  '.mov',
  '.mkv',
  '.webm',
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.o',
  '.obj',
  '.class',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.lock',
  '.min.js',
  '.min.css',
]);

/** 检测二进制内容 */
function isBinaryContent(content: string): boolean {
  const sample = content.slice(0, 8000);
  let nullCount = 0;
  for (let i = 0; i < sample.length; i++) {
    if (sample.charCodeAt(i) === 0) nullCount++;
  }
  return nullCount > 0;
}

/**
 * 遍历目录并对所有符合条件的文件进行分块
 */
export async function chunkDirectory(
  rootDir: string,
  opts: ChunkOptions = {}
): Promise<CodeChunk[]> {
  const windowLines = opts.windowLines ?? 60;
  const overlap = opts.overlap ?? 12;
  const maxChunkChars = opts.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const skipExts = opts.skipExtensions ?? DEFAULT_IGNORE_EXTS;
  const maxFileSize = opts.maxFileSize ?? 1_000_000; // 1MB
  const onSkip = opts.onSkip;
  const useAutoChunk = opts.useAutoChunk ?? true; // 默认启用自适应分块

  const chunks: CodeChunk[] = [];
  const normalizedRoot = path.resolve(rootDir);

  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      if (onSkip) onSkip(path.relative(normalizedRoot, dir), 'readError');
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path
        .relative(normalizedRoot, fullPath)
        .replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(entry.name)) {
          onSkip?.(relPath, 'defaultDir');
          continue;
        }
        if (entry.name.startsWith('.')) {
          onSkip?.(relPath, 'defaultDir');
          continue;
        }
        // KB-SEM（2026-08-27）：知识库内部 raw/ 源目录不索引（上传二进制伴侣 md），
        // 与 FileDocsProvider 扫描一致；.knowledge-trash 已由 . 前缀过滤覆盖
        if (entry.name === 'raw') {
          onSkip?.(relPath, 'defaultDir');
          continue;
        }
        await walk(fullPath);
        continue;
      }

      if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase();
        const ext = path.extname(lowerName);
        const multiSuffixes = Array.from(skipExts)
          .filter((item) => item.lastIndexOf('.') > 0)
          .map((item) => item.toLowerCase());
        const skippedByExtension =
          skipExts.has(ext) ||
          multiSuffixes.some((suffix) => lowerName.endsWith(suffix));
        if (skippedByExtension) {
          onSkip?.(relPath, 'binaryExt');
          continue;
        }

        let stat: Stats;
        try {
          stat = await fs.stat(fullPath);
        } catch {
          onSkip?.(relPath, 'readError');
          continue;
        }

        if (stat.size > maxFileSize) {
          onSkip?.(relPath, 'tooLarge');
          continue;
        }

        let content: string;
        try {
          content = await fs.readFile(fullPath, 'utf-8');
        } catch {
          onSkip?.(relPath, 'readError');
          continue;
        }

        // 检测二进制内容
        if (isBinaryContent(content)) {
          onSkip?.(relPath, 'binaryContent');
          continue;
        }

        const fileChunks = useAutoChunk
          ? autoChunk(content, relPath, opts)
          : chunkText(content, relPath, windowLines, overlap, maxChunkChars);
        // KB-SEM（2026-08-27）：携带真实文件 mtime，供增量构建比较文件是否修改
        for (const c of fileChunks) c.mtimeMs = stat.mtimeMs;
        chunks.push(...fileChunks);
      }
    }
  }

  await walk(normalizedRoot);
  return chunks;
}
