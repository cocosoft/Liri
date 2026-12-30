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
 * SourceChunkStore — R4 原文分块页码索引存储
 *
 * 编译文档类 raw（PDF/XLSX 等）成功后，把抽取原文按 locators 切成的原文块
 * （携带 page/section/tableId）落库（租户级 DB）。检索期按块文本 LIKE 命中，
 * 命中块直接可得 doc.pdf#p.N 引用（不依赖 LLM 页摘要与原文的逐字一致性）。
 *
 * **归属（2026-10-25，租户级 DB §6.1）**：与 RuleStore / RecordStore / LineageStore 同口径
 * —— 库按**租户**分（`tenants/<t>/app.db`），租户内按 `owner_key`（`<tenant>:<user>`）行级隔离。
 * 主键 `id` 是内容派生（`${rawPath}:${c.seq}`）⇒ 新库复合 PK `(id, owner_key)`，同租户两用户
 * 编译相同 raw 互不覆盖；旧库（ALTER 补列）保持单列 PK，仅含 `local:local` 行 ⇒ 无碰撞面。
 * 直接 `new SourceChunkStore()`（编译写路径 / `refreshSourceChunksForRaw`）在 init 时按当前请求
 * 身份解析库；请求作用域读路径走 `getSourceChunkStore()`。
 *
 * 与 RecordStore/RuleStore 同模式：SimpleMutex 防并发 WAL 锁冲突。
 */

import { readFile } from 'fs/promises';
import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
import { SimpleMutex } from '@openliri/kernel';
import type { EvidenceSidecar } from '../evidence/EvidenceLocator';
import { loadSidecar } from '../evidence/EvidenceLocator';
import type { ExtractedDocument } from '@openliri/infra/media/doc/types';
import { buildSourceChunks, type SourceChunk } from './sourceChunker';
import { escapeLikePattern } from '../search/routerText';

const logger = getLogger('knowledge:source:store');

/** 原文块表名 */
export const SOURCE_CHUNKS_TABLE = 'knowledge_source_chunks';

/** 存储行（含 raw_path 定位） */
export interface StoredSourceChunk {
  rawPath: string;
  seq: number;
  page?: number;
  section?: string;
  tableId?: string;
  text: string;
  updatedAt: number;
}

/** 原文块查询过滤 */
export interface SourceChunkQuery {
  limit?: number;
}

/** sqlite 行 → StoredSourceChunk */
function rowToChunk(row: Record<string, unknown>): StoredSourceChunk {
  const chunk: StoredSourceChunk = {
    rawPath: String(row.raw_path),
    seq: Number(row.seq),
    text: String(row.text),
    updatedAt: Number(row.updated_at),
  };
  if (row.page !== null && row.page !== undefined) {
    chunk.page = Number(row.page);
  }
  if (row.section) chunk.section = String(row.section);
  if (row.table_id) chunk.tableId = String(row.table_id);
  return chunk;
}

export class SourceChunkStore {
  private db: Database | null = null;
  private dbPath?: string;
  private dbMutex = new SimpleMutex();
  /** 进行中的初始化（并发调用共享，避免重复打开连接） */
  private initPromise: Promise<void> | null = null;

  /**
   * @param dbPath 显式库路径（测试/工具注入）；缺省由 `init()` 惰性解析 ——
   *   2026-10-25 租户级 DB §6.1：默认参数会在**构造时**解析路径，模块级单例在无请求
   *   身份下构造会把库钉死共享 `app.db` ⇒ 改惰性解析（按当前请求身份解析租户库）。
   */
  constructor(dbPath?: string) {
    this.dbPath = dbPath;
  }

  /** 初始化数据库连接并建表（幂等 + 并发安全） */
  async init(): Promise<void> {
    if (this.db) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.doInit();
    }
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private async doInit(): Promise<void> {
    const dbPath = this.dbPath ?? resolveTenantDbPath();
    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(dbPath, (err: Error | null) => {
        if (err) reject(err);
        else resolve(db);
      });
    });

    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.run(
          `CREATE TABLE IF NOT EXISTS ${SOURCE_CHUNKS_TABLE} (
            id           TEXT NOT NULL,
            raw_path     TEXT NOT NULL,
            seq          INTEGER NOT NULL,
            page         INTEGER,
            section      TEXT,
            table_id     TEXT,
            text         TEXT NOT NULL,
            updated_at   INTEGER NOT NULL,
            owner_key    TEXT NOT NULL DEFAULT 'local:local',
            PRIMARY KEY (id, owner_key)
          )`,
          (err: Error | null) => {
            if (err) {
              reject(err);
              return;
            }
            this.db!.run(
              `CREATE INDEX IF NOT EXISTS idx_source_chunks_raw
                 ON ${SOURCE_CHUNKS_TABLE}(raw_path)`
            );
            this.db!.run(
              `CREATE INDEX IF NOT EXISTS idx_source_chunks_page
                 ON ${SOURCE_CHUNKS_TABLE}(raw_path, page)`
            );
            // 补 owner_key 列（2026-10-25，租户级 DB §6.1）：已建表的库没有该列。
            // SQLite 的 `ALTER TABLE` 不能改主键 ⇒ 旧库保持单列 PK；旧库只可能是本地库
            // （只含 `local:local` 行）⇒ 不会与租户行碰撞（存量行落默认值即本地身份）。
            // sqlite3 db.run 无回调时静默吞错 ⇒ 必须传回调判成败，`/duplicate column/i` 过滤。
            this.db!.run(
              `ALTER TABLE ${SOURCE_CHUNKS_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
              (alterErr: Error | null) => {
                if (alterErr && !/duplicate column/i.test(alterErr.message)) {
                  logger.warn('knowledge_source_chunks 补 owner_key 失败', {
                    error: alterErr.message,
                  });
                }
                resolve();
              }
            );
          }
        );
      });
    });

    logger.info('原文块存储已初始化');
  }

  /** 当前身份归属键（本地 ⇒ `local:local`；租户 ⇒ `<tenant>:<user>`） */
  private owner(): string {
    return getRequestPrincipalKey();
  }

  /** 替换某 raw 的原文块（先清后插；重编译防残留；只作用于本归属者） */
  async replaceForRaw(rawPath: string, chunks: SourceChunk[]): Promise<number> {
    if (typeof rawPath !== 'string' || !rawPath) return 0;
    if (!Array.isArray(chunks) || chunks.length === 0) {
      await this.deleteByRaw(rawPath);
      return 0;
    }
    await this.init();

    const now = Date.now();
    const owner = this.owner();
    // issue #2182：删除旧块 + 插入新块必须原子事务，失败回滚保留旧索引
    await this.dbMutex.run<void>(() => {
      return new Promise<void>((resolve, reject) => {
        const db = this.db!;
        const runSql = (sql: string, params: unknown[]): Promise<void> =>
          new Promise<void>((res, rej) => {
            db.run(sql, params, (err: Error | null) => {
              if (err) rej(err);
              else res();
            });
          });
        void (async () => {
          try {
            await runSql('BEGIN IMMEDIATE', []);
          } catch (err) {
            reject(err);
            return;
          }
          try {
            await runSql(
              `DELETE FROM ${SOURCE_CHUNKS_TABLE} WHERE raw_path = ? AND owner_key = ?`,
              [rawPath, owner]
            );
            for (const c of chunks) {
              await runSql(
                `INSERT INTO ${SOURCE_CHUNKS_TABLE}
                   (id, raw_path, seq, page, section, table_id, text, updated_at, owner_key)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  `${rawPath}:${c.seq}`,
                  rawPath,
                  c.seq,
                  c.page ?? null,
                  c.section ?? null,
                  c.tableId ?? null,
                  c.text,
                  now,
                  owner,
                ]
              );
            }
            await runSql('COMMIT', []);
            resolve();
          } catch (err) {
            await runSql('ROLLBACK', []).catch(() => {});
            reject(err);
          }
        })();
      });
    });
    return chunks.length;
  }

  /** 删除某 raw 的全部原文块（返回删除数；只删本归属者的） */
  async deleteByRaw(rawPath: string): Promise<number> {
    if (typeof rawPath !== 'string' || !rawPath) return 0;
    await this.init();
    const owner = this.owner();

    let affected = 0;
    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.all(
          `SELECT COUNT(*) AS n FROM ${SOURCE_CHUNKS_TABLE} WHERE raw_path = ? AND owner_key = ?`,
          [rawPath, owner],
          (err: Error | null, rows: unknown[]) => {
            if (err) {
              reject(err);
              return;
            }
            affected =
              Number((rows[0] as { n?: unknown } | undefined)?.n ?? 0) ?? 0;
            this.db!.run(
              `DELETE FROM ${SOURCE_CHUNKS_TABLE} WHERE raw_path = ? AND owner_key = ?`,
              [rawPath, owner],
              (delErr: Error | null) => {
                if (delErr) reject(delErr);
                else resolve();
              }
            );
          }
        );
      });
    });

    return affected;
  }

  /** 按关键字检索原文块（text LIKE；只检索本归属者的） */
  async search(
    q: string,
    filters: SourceChunkQuery = {}
  ): Promise<StoredSourceChunk[]> {
    if (typeof q !== 'string' || !q.trim()) return [];
    await this.init();
    const owner = this.owner();
    const safeFilters =
      filters && typeof filters === 'object'
        ? filters
        : ({} as SourceChunkQuery);
    const rawLimit = Number(safeFilters.limit ?? 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.floor(rawLimit)))
      : 10;
    const like = `%${escapeLikePattern(q)}%`;

    return new Promise((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${SOURCE_CHUNKS_TABLE}
         WHERE owner_key = ? AND text LIKE ? ESCAPE '\\'
         ORDER BY LENGTH(text) ASC, seq ASC
         LIMIT ?`,
        [owner, like, limit],
        (err: Error | null, rows: unknown[]) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(
            (rows as Array<Record<string, unknown>>).map((r) => rowToChunk(r))
          );
        }
      );
    });
  }

  /** 关闭连接 */
  async close(): Promise<void> {
    if (!this.db) return;
    await new Promise<void>((resolve) => {
      this.db!.close(() => resolve());
    });
    this.db = null;
    this.initPromise = null;
  }
}

/**
 * 请求作用域 SourceChunkStore 单例（2026-10-25，租户级 DB §6.1）
 *
 * 编译写路径（KnowledgeCompiler / refreshSourceChunksForRaw）保持 `new SourceChunkStore()`
 * 直构 —— 无请求身份时归属 `local:local`；请求作用域读路径（KnowledgeSearchTool /
 * UnifiedSearchService）用本函数取**每次按当前请求身份解析**的单例，避免模块级常量在载入时
 * 锁定库（与 TaskStore 载入期锁库的错分区读同源）。
 *
 * 显式 dbPath 按路径分桶（测试隔离），不与默认/租户单例混用。
 */
const localInstance = new SourceChunkStore();
const scopedInstances = new Map<string, SourceChunkStore>();
const explicitInstances = new Map<string, SourceChunkStore>();

export function getSourceChunkStore(dbPath?: string): SourceChunkStore {
  if (dbPath) {
    let inst = explicitInstances.get(dbPath);
    if (!inst) {
      inst = new SourceChunkStore(dbPath);
      explicitInstances.set(dbPath, inst);
    }
    return inst;
  }
  const principal = getRequestPrincipal();
  if (isLocalPrincipal(principal)) {
    return localInstance;
  }
  const key = principalKeyOf(principal);
  let scoped = scopedInstances.get(key);
  if (!scoped) {
    const created = new SourceChunkStore();
    scopedInstances.set(key, created);
    scoped = created;
    // #2696：释放 scoped 资源时同步摘除缓存条目，避免已关闭实例被复用/新连接无清理回调
    registerScopedResource(key, async () => {
      try {
        await created.close();
      } finally {
        if (scopedInstances.get(key) === created) scopedInstances.delete(key);
      }
    });
  }
  return scoped;
}

/** 仅测试：重置租户/显式路径单例桶 */
export function resetSourceChunkStoreScopedForTest(): void {
  scopedInstances.clear();
  explicitInstances.clear();
}

/**
 * R4 编译钩子：为单个文档 raw 刷新原文块索引。
 * 优先复用 sidecar（PDF pagesText + locators，避免二次解析）；
 * 无 pagesText 的（XLSX/DOCX）回退完整抽取。locators 为空（DOCX/文本类）→ 清空该 raw 旧块。
 * @param rawFile raw 文件绝对路径
 * @param dbPath 测试注入用（默认统一 app.db）
 * @returns 生成的原文块数（无定位/空文本返回 0）
 */
export async function refreshSourceChunksForRaw(
  rawFile: string,
  dbPath?: string
): Promise<number> {
  const store = new SourceChunkStore(dbPath);
  // 动态导入：TextExtractor 依赖树可触达 KnowledgeCompiler（TDZ 环，2026-10-25
  // 冷启动实测）—— 本钩子低频，运行时求值即可，不参与 SourceChunkStore 静态图。
  const { extractDocument } =
    await import('../ingestion/extractors/TextExtractor');
  try {
    const sidecar: EvidenceSidecar | null = await loadSidecar(rawFile);
    let chunks: SourceChunk[] = [];

    if (sidecar && sidecar.locators.length > 0 && sidecar.pagesText?.length) {
      const text = sidecar.pagesText.join('\n\n');
      const ir: ExtractedDocument = {
        path: rawFile,
        ext: sidecar.ext ?? '',
        text,
        pagesText: sidecar.pagesText,
        locators: sidecar.locators,
        meta: { charCount: text.length, pageCount: sidecar.pageCount },
      };
      chunks = buildSourceChunks(ir);
    } else {
      const extracted = await extractDocument(rawFile);
      if (extracted) chunks = buildSourceChunks(extracted);
    }

    if (chunks.length === 0) {
      await store.deleteByRaw(rawFile);
      return 0;
    }
    await store.replaceForRaw(rawFile, chunks);
    return chunks.length;
  } finally {
    await store.close();
  }
}

/** 删除单个 raw 的全部原文块（raw 被删除/清理时使用；只删当前归属） */
export async function deleteSourceChunksForRaw(
  rawFile: string,
  dbPath?: string
): Promise<number> {
  const store = new SourceChunkStore(dbPath);
  try {
    return await store.deleteByRaw(rawFile);
  } finally {
    await store.close();
  }
}

/** 读取 raw 的 companion .meta.json pages（无则空数组；损坏容忍） */
export async function readRawMetaPages(rawFile: string): Promise<string[]> {
  try {
    const meta = JSON.parse(
      await readFile(`${rawFile}.meta.json`, 'utf-8')
    ) as { pages?: string[] };
    return Array.isArray(meta.pages) ? meta.pages : [];
  } catch {
    return [];
  }
}
