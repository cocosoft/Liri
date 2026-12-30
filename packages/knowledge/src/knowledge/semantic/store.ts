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
 * 语义向量存储 (SemanticStore)
 *
 * JSONL 追加写入（Ctrl+C 安全）+ 线性余弦相似度扫描。
 * 适用于 ≤10k 分块，更大规模应迁移到向量数据库。
 *
 * 借鉴: DeepSeek-Reasonix src/index/semantic/store.ts
 */

import * as fs from 'fs/promises';
import { createReadStream } from 'fs';
import * as path from 'path';
import { createInterface } from 'readline';
import type { CodeChunk } from './chunker';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:semantic');

/** 索引条目 */
export interface IndexEntry extends CodeChunk {
  /** #2038：调用方自定义向量条目 id（缺省回退 path#Lstart-Lend） */
  id?: string;
  /** 嵌入向量 */
  embedding: Float32Array;
  /** 文件修改时间（毫秒） */
  mtimeMs: number;
}

/** 搜索结果 */
export interface SearchHit {
  entry: IndexEntry;
  /** 余弦相似度分数 (0-1) */
  score: number;
}

/** 索引元数据 */
export interface IndexMeta {
  provider: string;
  model: string;
  version: number;
  dim: number;
  updatedAt: string;
}

/** 索引身份 */
export interface IndexIdentity {
  provider: string;
  model: string;
}

export const STORE_VERSION = 1;
const META_FILE = 'index.meta.json';
const DATA_FILE = 'index.jsonl';

// ─── 元数据读写 ──────────────────────────────────────────────────────────────

export async function readIndexMeta(
  indexDir: string
): Promise<IndexMeta | null> {
  let parsed: unknown;
  try {
    const raw = await fs.readFile(path.join(indexDir, META_FILE), 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  // issue #2554：按 IndexMeta 契约严格校验字段类型，畸形元数据视为无效
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const meta = parsed as Record<string, unknown>;
  if (typeof meta.provider !== 'string' || meta.provider.trim() === '') {
    return null;
  }
  if (typeof meta.model !== 'string' || meta.model.trim() === '') {
    return null;
  }
  if (meta.version !== STORE_VERSION) return null;
  if (
    typeof meta.dim !== 'number' ||
    !Number.isFinite(meta.dim) ||
    meta.dim <= 0
  ) {
    return null;
  }
  if (meta.updatedAt !== undefined && typeof meta.updatedAt !== 'string') {
    return null;
  }
  return {
    provider: meta.provider,
    model: meta.model,
    version: STORE_VERSION,
    dim: meta.dim,
    updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : '',
  };
}

export async function writeIndexMeta(
  indexDir: string,
  meta: IndexMeta
): Promise<void> {
  await fs.mkdir(indexDir, { recursive: true });
  await fs.writeFile(
    path.join(indexDir, META_FILE),
    JSON.stringify(meta, null, 2),
    'utf8'
  );
}

export async function wipeStoreFiles(indexDir: string): Promise<void> {
  await fs.rm(path.join(indexDir, DATA_FILE), { force: true });
  await fs.rm(path.join(indexDir, META_FILE), { force: true });
}

/** 有效嵌入向量：非空且所有分量为有限数值 */
function isValidEmbedding(value: unknown): value is Float32Array {
  if (!(value instanceof Float32Array) || value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Number.isFinite(value[i]!)) return false;
  }
  return true;
}

/**
 * 校验一批条目的向量维度一致，返回统一维度。
 * issue #2552：维度不一致/非法向量直接拒绝整批，避免部分写入不可检索条目。
 */
function validateEntriesDimension(
  entries: readonly IndexEntry[],
  expectedDim = 0
): number {
  let dim = expectedDim;
  for (const entry of entries) {
    if (!isValidEmbedding(entry.embedding)) {
      throw new Error(
        `语义索引条目 ${entry.path} 的向量无效（需为非空有限 Float32Array）`
      );
    }
    if (dim === 0) {
      dim = entry.embedding.length;
    } else if (entry.embedding.length !== dim) {
      throw new Error(
        `语义索引向量维度不一致（${entry.path}）：期望 ${dim}，实际 ${entry.embedding.length}`
      );
    }
  }
  return dim;
}

// ─── SemanticStore 类 ────────────────────────────────────────────────────────

export class SemanticStore {
  private entries: IndexEntry[] = [];
  private dim = 0;

  constructor(
    public readonly indexDir: string,
    public readonly identity: IndexIdentity
  ) {}

  get empty(): boolean {
    return this.entries.length === 0;
  }

  get size(): number {
    return this.entries.length;
  }

  get all(): readonly IndexEntry[] {
    return this.entries;
  }

  /** 向量维度（用于检测索引与查询模型不一致） */
  get dimension(): number {
    return this.dim;
  }

  /**
   * 添加条目
   */
  async add(entries: readonly IndexEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // issue #1976：写盘成功后才更新内存状态，失败不产生脏条目
    const nextDim = validateEntriesDimension(entries, this.dim);
    const nextEntries = [...this.entries, ...entries];

    const lines: string[] = [];
    for (const entry of entries) {
      lines.push(serializeEntry(entry));
    }

    await fs.mkdir(this.indexDir, { recursive: true });
    await fs.appendFile(
      path.join(this.indexDir, DATA_FILE),
      lines.join('\n') + '\n',
      'utf8'
    );

    await writeIndexMeta(this.indexDir, {
      provider: this.identity.provider,
      model: this.identity.model,
      version: STORE_VERSION,
      dim: nextDim,
      updatedAt: new Date().toISOString(),
    });
    this.entries = nextEntries;
    this.dim = nextDim;
  }

  /**
   * 余弦相似度搜索
   *
   * @param queryEmbedding 查询向量
   * @param topK 返回前 K 个结果
   * @param minScore 最低相似度阈值
   */
  search(
    queryEmbedding: Float32Array,
    topK: number = 10,
    minScore: number = 0.3
  ): SearchHit[] {
    if (this.entries.length === 0 || queryEmbedding.length !== this.dim)
      return [];

    const hits: SearchHit[] = [];
    for (const entry of this.entries) {
      if (entry.embedding.length !== this.dim) continue;
      const score = cosineSimilarity(queryEmbedding, entry.embedding);
      if (score >= minScore) {
        hits.push({ entry, score });
      }
    }

    hits.sort((a, b) => b.score - a.score);
    const safeTopK = Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 10;
    return hits.slice(0, safeTopK);
  }

  /**
   * 从 JSONL 文件加载索引
   *
   * 2026-12-27（Phase 36）：改为流式逐行解析，避免 769MB index.jsonl 一次
   * `readFile` 产生数百 MB 字符串峰值；保留损坏行跳过与缺失文件清空语义。
   */
  async load(): Promise<void> {
    const dataPath = path.join(this.indexDir, DATA_FILE);
    this.entries = [];
    // #1947：重新加载时重置维度，避免替换为不同维度索引后搜索恒为空
    this.dim = 0;
    try {
      await streamIndexEntries(
        dataPath,
        (entry) => {
          // issue #2552：加载时保证所有条目与当前维度一致，异构条目跳过
          if (!isValidEmbedding(entry.embedding)) {
            logger.warn('语义索引条目向量无效，已跳过', {
              path: entry.path,
            });
            return;
          }
          if (this.dim === 0) this.dim = entry.embedding.length;
          if (entry.embedding.length !== this.dim) {
            logger.warn('语义索引条目维度不一致，已跳过', {
              path: entry.path,
              expected: this.dim,
              actual: entry.embedding.length,
            });
            return;
          }
          this.entries.push(entry);
        },
        (err) => {
          handleError(err, {
            module: 'knowledge:semantic',
            action: 'parseIndexLine',
          });
        }
      );
    } catch {
      this.entries = [];
      this.dim = 0;
    }
  }

  /**
   * 清空内存中的索引
   */
  clear(): void {
    this.entries = [];
    this.dim = 0;
  }

  /**
   * 整体替换索引（原子重写 JSONL + meta）
   *
   * KB-SEM（2026-08-27）：替代「clear 内存 + add 追加」的组合——add 是磁盘 append，
   * 先清内存再 add 会导致旧条目残留 + 重复累积。replaceAll 通过写临时文件后 rename
   * 原子替换整个索引文件，供删除/增量更新使用。
   */
  async replaceAll(entries: readonly IndexEntry[]): Promise<void> {
    const snapshot = entries.map((e) => e);
    // 校验必须在改写内存/磁盘前完成（issue #2552：拒绝时不得部分写入）
    const nextDim = validateEntriesDimension(snapshot);

    await fs.mkdir(this.indexDir, { recursive: true });
    const dataPath = path.join(this.indexDir, DATA_FILE);
    const tmpPath = `${dataPath}.tmp`;
    // 2026-12-27（Phase 36）：流式写回，避免 36k 条目一次性 map/join 成 769MB 字符串峰值
    await writeIndexEntriesStreaming(tmpPath, snapshot);
    await fs.rename(tmpPath, dataPath);

    // issue #2553：空索引也同步更新 meta（dim=0），不得残留旧维度/时间戳
    await writeIndexMeta(this.indexDir, {
      provider: this.identity.provider,
      model: this.identity.model,
      version: STORE_VERSION,
      dim: nextDim,
      updatedAt: new Date().toISOString(),
    });
    // issue #1976：磁盘全部成功后再切换内存状态
    this.entries = snapshot;
    this.dim = nextDim;
  }
}

// ─── 序列化 ──────────────────────────────────────────────────────────────────

function serializeEntry(entry: IndexEntry): string {
  const obj: Record<string, unknown> = {
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    text: entry.text,
    embedding: Array.from(entry.embedding),
    mtimeMs: entry.mtimeMs,
  };
  // B2（2026-09-08）：上下文富化依赖块链字段，全量落盘——
  // 此前仅 6 字段往返，pre/next/parentChunkId/contextHeader/page 等在写入即丢失
  if (entry.id !== undefined) obj.id = entry.id;
  if (entry.preChunkId !== undefined) obj.preChunkId = entry.preChunkId;
  if (entry.nextChunkId !== undefined) obj.nextChunkId = entry.nextChunkId;
  if (entry.parentChunkId !== undefined)
    obj.parentChunkId = entry.parentChunkId;
  if (entry.contextHeader !== undefined)
    obj.contextHeader = entry.contextHeader;
  if (entry.page !== undefined) obj.page = entry.page;
  if (entry.section !== undefined) obj.section = entry.section;
  if (entry.tableId !== undefined) obj.tableId = entry.tableId;
  return JSON.stringify(obj);
}

/**
 * 流式写入 JSONL 索引条目（分块写入，避免拼接整份大字符串）。
 */
export async function writeIndexEntriesStreaming(
  dataPath: string,
  entries: readonly IndexEntry[]
): Promise<void> {
  const handle = await fs.open(dataPath, 'w');
  try {
    let buffer = '';
    for (const entry of entries) {
      buffer += serializeEntry(entry) + '\n';
      if (buffer.length >= 1024 * 1024) {
        await handle.write(buffer, null, 'utf8');
        buffer = '';
      }
    }
    if (buffer.length > 0) {
      await handle.write(buffer, null, 'utf8');
    }
  } finally {
    await handle.close();
  }
}

/**
 * 流式读取 JSONL 索引条目（逐行解析，不把整个文件读入内存）。
 * 损坏行通过 onError 上报后继续解析后续行。
 */
export async function streamIndexEntries(
  dataPath: string,
  onEntry: (entry: IndexEntry) => void,
  onError?: (err: unknown) => void
): Promise<void> {
  const input = createReadStream(dataPath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        onEntry(deserializeEntry(line));
      } catch (err) {
        // @ignore-catch — 损坏行交由 onError 上报后继续解析后续行
        onError?.(err);
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

function deserializeEntry(line: string): IndexEntry {
  const obj = JSON.parse(line) as Record<string, unknown>;
  const entry: IndexEntry = {
    path: obj.path as string,
    startLine: obj.startLine as number,
    endLine: obj.endLine as number,
    text: obj.text as string,
    embedding: new Float32Array(obj.embedding as number[]),
    mtimeMs: obj.mtimeMs as number,
  };
  // 兼容旧行（字段缺失时为 undefined，不填充）
  if (typeof obj.id === 'string') entry.id = obj.id;
  if (typeof obj.preChunkId === 'string') entry.preChunkId = obj.preChunkId;
  if (typeof obj.nextChunkId === 'string') entry.nextChunkId = obj.nextChunkId;
  if (typeof obj.parentChunkId === 'string')
    entry.parentChunkId = obj.parentChunkId;
  if (typeof obj.contextHeader === 'string')
    entry.contextHeader = obj.contextHeader;
  if (typeof obj.page === 'number') entry.page = obj.page;
  if (typeof obj.section === 'string') entry.section = obj.section;
  if (typeof obj.tableId === 'string') entry.tableId = obj.tableId;
  return entry;
}

// ─── 余弦相似度 ──────────────────────────────────────────────────────────────

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  // #1975：维度不一致/空向量直接返回 0，避免 NaN 或静默截断错误分数
  if (a.length === 0 || a.length !== b.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  if (denominator === 0) return 0;
  return dotProduct / denominator;
}
