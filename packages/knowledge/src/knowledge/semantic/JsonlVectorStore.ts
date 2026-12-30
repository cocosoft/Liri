// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * JsonlVectorStore — 基于 JSONL 的 IVectorStore 实现
 *
 * 适配现有 SemanticStore，保持向后兼容。
 * 用于开发模式和低数据量场景，以及 sqlite-vec 不可用时的降级方案。
 *
 * 实现限制：线性扫描，建议数据量 < 10K 分块。
 */

import type { IVectorStore, VectorEntry, SearchHit } from './IVectorStore';
import type { IndexEntry, IndexIdentity, IndexMeta } from './store';
import { SemanticStore, readIndexMeta, writeIndexMeta } from './store';

/** B2：把 store 的 IndexEntry 映射为 VectorEntry（id + 块链/上下文字段全透传） */
function toVectorEntry(entry: IndexEntry): VectorEntry {
  const v: VectorEntry = {
    id: entry.id ?? `${entry.path}#L${entry.startLine}-L${entry.endLine}`,
    path: entry.path,
    startLine: entry.startLine,
    endLine: entry.endLine,
    text: entry.text,
    embedding: entry.embedding,
    mtimeMs: entry.mtimeMs,
  };
  if (entry.preChunkId !== undefined) v.preChunkId = entry.preChunkId;
  if (entry.nextChunkId !== undefined) v.nextChunkId = entry.nextChunkId;
  if (entry.parentChunkId !== undefined) v.parentChunkId = entry.parentChunkId;
  if (entry.contextHeader !== undefined) v.contextHeader = entry.contextHeader;
  return v;
}

export class JsonlVectorStore implements IVectorStore {
  private store: SemanticStore;
  private indexDir: string;

  constructor(indexDir: string, identity: IndexIdentity) {
    this.indexDir = indexDir;
    this.store = new SemanticStore(indexDir, identity);
  }

  /** 初始化加载已有数据 */
  async initialize(): Promise<void> {
    await this.store.load();
  }

  async upsert(entries: VectorEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const entryKey = (entry: {
      id?: string;
      path: string;
      startLine: number;
      endLine: number;
    }): string =>
      typeof entry.id === 'string' && entry.id.length > 0
        ? entry.id
        : `${entry.path}#L${entry.startLine}-L${entry.endLine}`;
    const incoming = new Map(entries.map((entry) => [entryKey(entry), entry]));
    // #1971/#2038：按 id（缺省 path#Lstart-Lend）去重替换，保留 id 与其它条目
    const merged: IndexEntry[] = [
      ...this.store.all.filter((entry) => !incoming.has(entryKey(entry))),
      ...entries.map((entry) => ({
        ...(typeof entry.id === 'string' && entry.id.length > 0
          ? { id: entry.id }
          : {}),
        path: entry.path,
        startLine: entry.startLine,
        endLine: entry.endLine,
        text: entry.text,
        embedding: entry.embedding,
        mtimeMs: entry.mtimeMs,
        ...(entry.preChunkId !== undefined
          ? { preChunkId: entry.preChunkId }
          : {}),
        ...(entry.nextChunkId !== undefined
          ? { nextChunkId: entry.nextChunkId }
          : {}),
        ...(entry.parentChunkId !== undefined
          ? { parentChunkId: entry.parentChunkId }
          : {}),
        ...(entry.contextHeader !== undefined
          ? { contextHeader: entry.contextHeader }
          : {}),
      })),
    ];
    await this.store.replaceAll(merged);
  }

  async search(
    queryEmbedding: Float32Array,
    topK: number = 10,
    minScore: number = 0.3
  ): Promise<SearchHit[]> {
    const hits = this.store.search(queryEmbedding, topK, minScore);
    // B2：块链/上下文字段随命中全量透传，供富化 getById 使用
    return hits.map((hit) => ({
      entry: toVectorEntry(hit.entry),
      score: hit.score,
    }));
  }

  async deleteByPath(path: string): Promise<void> {
    // KB-SEM（2026-08-27）：改为原子重写整个 JSONL——
    // 原实现「内存 filter + clear + add」因 add 是磁盘 append 会残留旧条目 +
    // 重复累积；replaceAll 写临时文件后 rename 原子替换
    const all = this.store.all.filter((e) => e.path !== path);
    await this.store.replaceAll(all);
  }

  async clear(): Promise<void> {
    // #1973：清空内存并重写为空索引文件，保证重启/重新加载后旧数据不复活；
    // #2553：replaceAll([]) 同步把 meta 的 dim 更新为 0，避免残留旧维度。
    await this.store.replaceAll([]);
  }

  async count(): Promise<number> {
    return this.store.size;
  }

  async getMeta(): Promise<IndexMeta | null> {
    return readIndexMeta(this.indexDir);
  }

  async setMeta(meta: IndexMeta): Promise<void> {
    // 只写 meta，不清空已有向量条目
    await writeIndexMeta(this.indexDir, meta);
  }

  /** 导出全部条目（供迁移/备份；按当前已加载索引） */
  async getAllEntries(): Promise<VectorEntry[]> {
    return this.store.all.map(toVectorEntry);
  }

  async getById(id: string): Promise<VectorEntry | null> {
    const entry = this.store.all.find((e) => {
      const eid = e.id ?? `${e.path}#L${e.startLine}-L${e.endLine}`;
      return eid === id;
    });
    if (!entry) return null;
    return toVectorEntry(entry);
  }

  async getByPath(path: string): Promise<VectorEntry[]> {
    return this.store.all.filter((e) => e.path === path).map(toVectorEntry);
  }
}
