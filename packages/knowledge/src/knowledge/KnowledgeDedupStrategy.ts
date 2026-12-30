// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 知识去重策略 — KnowledgeDedupStrategy
 *
 * 写入前检测重复内容：
 *   1. 精确去重: SHA-256(normalized content) 比对已有文件
 *   2. 近似去重: title 相似度 > 0.85（可选，默认关闭）
 */

import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('knowledge:dedup');

interface DedupEntry {
  contentHash: string;
  filePath: string;
  title: string;
}

export interface DedupResult {
  isDuplicate: boolean;
  existingPath?: string;
  existingTitle?: string;
  similarity: number;
}

/** 去重比较口径：剥离 frontmatter + 压缩空白，避免格式差异漏判 */
function normalizeDedupContent(content: string): string {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  return body.replace(/\s+/g, ' ').trim();
}

function hashDedupContent(content: string): string {
  return createHash('sha256')
    .update(normalizeDedupContent(content))
    .digest('hex')
    .slice(0, 16);
}

export class KnowledgeDedupStrategy {
  private entries: Map<string, DedupEntry> = new Map();
  private baseDir: string;
  private enableFuzzy: boolean;
  private fuzzyThreshold: number;

  constructor(
    baseDir: string,
    options?: { enableFuzzy?: boolean; fuzzyThreshold?: number }
  ) {
    this.baseDir = baseDir;
    this.enableFuzzy = options?.enableFuzzy ?? false;
    this.fuzzyThreshold = options?.fuzzyThreshold ?? 0.85;
  }

  /** 从文件系统加载已有文件的 hash 索引 */
  async loadIndex(
    docFiles: Iterable<{ title: string; filePath: string }>
  ): Promise<void> {
    this.entries.clear();
    for (const doc of docFiles) {
      try {
        const fullPath = join(this.baseDir, doc.filePath);
        if (!existsSync(fullPath)) continue;
        const content = await readFile(fullPath, 'utf-8');
        const hash = hashDedupContent(content);
        this.entries.set(hash, {
          contentHash: hash,
          filePath: doc.filePath,
          title: doc.title,
        });
      } catch {
        // 跳过不可读文件
      }
    }
    logger.info('已加载去重索引', { count: this.entries.size });
  }

  /** 检测内容是否与已有文档重复 */
  async check(title: string, content: string): Promise<DedupResult> {
    if (typeof content !== 'string') {
      return { isDuplicate: false, similarity: 0 };
    }
    const safeTitle = typeof title === 'string' ? title : '';
    // 1. 精确去重
    const contentHash = hashDedupContent(content);
    const exactMatch = this.entries.get(contentHash);
    if (exactMatch) {
      return {
        isDuplicate: true,
        existingPath: exactMatch.filePath,
        existingTitle: exactMatch.title,
        similarity: 1.0,
      };
    }

    // 2. 近似去重（title 相似度）
    if (this.enableFuzzy && safeTitle) {
      const lowerTitle = safeTitle.toLowerCase().trim();
      for (const [, entry] of this.entries) {
        const sim = this.titleSimilarity(
          lowerTitle,
          entry.title.toLowerCase().trim()
        );
        if (sim >= this.fuzzyThreshold) {
          return {
            isDuplicate: true,
            existingPath: entry.filePath,
            existingTitle: entry.title,
            similarity: sim,
          };
        }
      }
    }

    return { isDuplicate: false, similarity: 0 };
  }

  /** 将新写入的文档注册到去重索引 */
  register(title: string, filePath: string, content: string): void {
    if (
      typeof title !== 'string' ||
      typeof filePath !== 'string' ||
      typeof content !== 'string'
    ) {
      return;
    }
    const hash = hashDedupContent(content);
    this.entries.set(hash, { contentHash: hash, filePath, title });
  }

  /** 从索引中移除文档 */
  remove(filePath: string): void {
    for (const [hash, entry] of this.entries) {
      if (entry.filePath === filePath) {
        // issue #2248：同一文件可能存在多个历史 hash，全部清理
        this.entries.delete(hash);
      }
    }
  }

  /** 简单标题相似度（Jaccard on words） */
  private titleSimilarity(a: string, b: string): number {
    const wordsA = new Set(a.split(/[\s\-_]+/).filter(Boolean));
    const wordsB = new Set(b.split(/[\s\-_]+/).filter(Boolean));
    if (wordsA.size === 0 || wordsB.size === 0) return 0;
    let intersection = 0;
    for (const w of wordsA) {
      if (wordsB.has(w)) intersection++;
    }
    const union = wordsA.size + wordsB.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }
}
