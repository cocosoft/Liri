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
 * S2: ProjectItemStore — 项目内容统一 SQLite 存储
 *
 * 每个项目一个 items.db，存储在 ~/.pyapp/data/projects/<projectId>/items.db
 * 替换 rules.md + artifacts.json 的散落文件存储
 * 包含 FTS5 全文搜索
 *
 * 参照 TaskStore 模式：延迟初始化 + CREATE TABLE IF NOT EXISTS
 */

import { Database } from '@openliri/infra/external';
import { isSafePathSegment, resolveDataDir } from '@openliri/infra/environment';
import { join } from 'path';
import { ProjectContextService } from '@modules/project/ProjectContextService';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'fs';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';

const logger = getLogger('workspace:ProjectItemStore');

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** search limit 归一化：仅正整数有效（上限 100），其余回退默认 20 */
function normalizeSearchLimit(limit: number): number {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20;
}

// ─── 类型定义 ───

/** 项目内容种类 */
export type ItemKind = 'context' | 'artifact';

/** PDCA 阶段（意图族，架构归一 B1-B6：单一真源 re-export） */
import { type PdcaIntent as PdcaPhase } from '@modules/tasks/phases';
export type { PdcaPhase };

/** 项目条目统一模型 */
export interface ProjectItem {
  id: string;
  projectId: string;
  kind: ItemKind;
  type?: string;
  /** 项目上下文所属领域（rules.md ## 领域 分组） */
  domain?: string;
  /** 产物关联的需求 ID（需求证据映射） */
  requirementId?: string;
  title: string;
  content: string;
  summary?: string;
  sessionId?: string;
  messageId?: string;
  /**
   * P34（2026-11-02）：条目所属**工作项** / **派工**。
   *
   * 由写入点按 `sessionId → ticket_assignments` 反查得到；缺省 ⇒ 普通对话条目
   * （读取侧不做任何假设，行为与改造前一致）。
   */
  workItemId?: string;
  assignmentId?: string;
  refIds?: string[];
  phase?: PdcaPhase;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

/** 数据库行（snake_case） */
interface ItemRow {
  id: string;
  project_id: string;
  kind: string;
  type: string | null;
  domain: string | null;
  requirement_id: string | null;
  title: string;
  content: string;
  summary: string | null;
  session_id: string | null;
  message_id: string | null;
  work_item_id: string | null;
  assignment_id: string | null;
  ref_ids: string | null;
  phase: string | null;
  tags: string | null;
  created_at: string;
  updated_at: string;
}

// ─── 序列化辅助 ───

/**
 * P2-1: 二元分词 — 将中文文本拆为二字词组，空格分隔
 * "家庭记账" → "家庭 庭记 记账"；非中文部分原样保留
 */
function bigramTokenize(text: string): string {
  if (!text) return '';
  const parts: string[] = [];
  let cjkBuffer = '';

  const flushCjk = () => {
    if (cjkBuffer.length >= 2) {
      for (let i = 0; i < cjkBuffer.length - 1; i++) {
        parts.push(cjkBuffer.slice(i, i + 2));
      }
    } else if (cjkBuffer.length === 1) {
      parts.push(cjkBuffer);
    }
    cjkBuffer = '';
  };

  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      cjkBuffer += ch;
    } else {
      flushCjk();
      if (ch.trim()) parts.push(ch);
    }
  }
  flushCjk();

  return parts.join(' ');
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toJsonStr(arr: string[] | undefined): string | null {
  if (!arr || arr.length === 0) return null;
  return JSON.stringify(arr);
}

function rowToItem(row: ItemRow): ProjectItem {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as ItemKind,
    type: row.type ?? undefined,
    domain: row.domain ?? undefined,
    requirementId: row.requirement_id ?? undefined,
    title: row.title,
    content: row.content,
    summary: row.summary ?? undefined,
    sessionId: row.session_id ?? undefined,
    messageId: row.message_id ?? undefined,
    workItemId: row.work_item_id ?? undefined,
    assignmentId: row.assignment_id ?? undefined,
    refIds: parseJsonArray(row.ref_ids),
    phase: (row.phase as PdcaPhase) ?? undefined,
    tags: parseJsonArray(row.tags),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ─── 建表 DDL ───

const PROJECT_ITEMS_TABLE_NAME = 'project_items';

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${PROJECT_ITEMS_TABLE_NAME} (
  id          TEXT PRIMARY KEY NOT NULL,
  project_id  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK(kind IN ('context', 'artifact')),
  type        TEXT,
  domain      TEXT,
  requirement_id TEXT,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  summary     TEXT,
  session_id  TEXT,
  message_id  TEXT,
  work_item_id TEXT,
  assignment_id TEXT,
  ref_ids     TEXT,
  phase       TEXT,
  tags        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`;

const UPSERT_SQL = `INSERT INTO ${PROJECT_ITEMS_TABLE_NAME}
  (id, project_id, kind, type, domain, requirement_id, title, content, summary,
   session_id, message_id, work_item_id, assignment_id, ref_ids, phase, tags,
   created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  kind = excluded.kind,
  type = excluded.type,
  domain = excluded.domain,
  requirement_id = excluded.requirement_id,
  title = excluded.title,
  content = excluded.content,
  summary = excluded.summary,
  session_id = excluded.session_id,
  message_id = excluded.message_id,
  work_item_id = excluded.work_item_id,
  assignment_id = excluded.assignment_id,
  ref_ids = excluded.ref_ids,
  phase = excluded.phase,
  tags = excluded.tags,
  updated_at = excluded.updated_at`;

// ─── Store 实现 ───

export class ProjectItemStore {
  private db: Database | null = null;
  private dbPath: string;
  private projectId: string;
  private dataDir: string;

  constructor(projectId: string, dataDir?: string) {
    // P0（issue #2585）：projectId 直接参与 `join(dataDir, 'projects', projectId, …)` ⇒
    // 必须是单一安全路径段，否则 `../../x` 可让 SQLite 在数据目录之外建库
    if (!isSafePathSegment(projectId)) {
      throw new AppError(
        `projectId 非法（必须是单一安全路径段）：${projectId}`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'PROJECT_ITEM_INVALID_PROJECT_ID'
      );
    }
    this.projectId = projectId;
    this.dataDir = dataDir ?? resolveDataDir();
    this.dbPath = join(this.dataDir, 'projects', projectId, 'items.db');
  }

  get path(): string {
    return this.dbPath;
  }

  /** 延迟初始化：打开/创建数据库 + 建表 */
  async initialize(): Promise<void> {
    if (this.db) return;

    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.init');
    span?.setAttribute('projectId', this.projectId);
    try {
      // issue #2586：建目录必须与 `this.dbPath` 同一根（显式 dataDir 时不得再用全局解析结果）
      const dir = join(this.dataDir, 'projects', this.projectId);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      this.db = await new Promise<Database>((resolve, reject) => {
        const db = new Database(this.dbPath, (err: Error | null) => {
          if (err) reject(err);
          else resolve(db);
        });
      });

      // P0-7: 开启 WAL 模式（支持并发读、单写者队列，避免同项目多会话写锁冲突）
      await new Promise<void>((resolve) => {
        this.db!.run('PRAGMA journal_mode=WAL', () => resolve());
      });

      await new Promise<void>((resolve, reject) => {
        this.db!.run(CREATE_TABLE_SQL, (err: Error | null) => {
          if (err) {
            reject(
              new AppError(
                'ProjectItemStore 建表失败',
                ErrorCategory.DATABASE,
                ErrorSeverity.HIGH,
                undefined,
                { error: String(err) }
              )
            );
          } else {
            // 建索引（不阻塞）
            this.db!.run(
              `CREATE INDEX IF NOT EXISTS idx_items_project ON ${PROJECT_ITEMS_TABLE_NAME}(project_id)`,
              () => {}
            );
            this.db!.run(
              `CREATE INDEX IF NOT EXISTS idx_items_kind ON ${PROJECT_ITEMS_TABLE_NAME}(kind)`,
              () => {}
            );
            this.db!.run(
              `CREATE INDEX IF NOT EXISTS idx_items_type ON ${PROJECT_ITEMS_TABLE_NAME}(type)`,
              () => resolve()
            );
          }
        });
      });

      // P34（2026-11-02）：存量库补列（幂等，只增不改）；索引必须在补列之后建。
      await this.ensureColumns();
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `CREATE INDEX IF NOT EXISTS idx_items_work_item ON ${PROJECT_ITEMS_TABLE_NAME}(work_item_id)`,
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });

      // FTS5 失败不阻塞
      try {
        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            `CREATE VIRTUAL TABLE IF NOT EXISTS project_items_fts
             USING fts5(title, content, summary, tokenize='unicode61')`,
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      } catch (e) {
        logger.warn('FTS5 创建失败，搜索降级为 LIKE', {
          projectId: this.projectId,
          error: (e as Error)?.message ?? String(e),
        });
      }

      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'init',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  private ensureDb(): Database {
    if (!this.db) {
      throw new AppError(
        'ProjectItemStore 未初始化',
        ErrorCategory.DATABASE,
        ErrorSeverity.HIGH
      );
    }
    return this.db;
  }

  /**
   * P34：存量库补列（本表首版无工作项绑定列）。
   *
   * 先 `PRAGMA table_info` 探测再 `ALTER TABLE ADD COLUMN`（幂等），
   * 避免重复建列报错；只增不改，不触碰既有数据。
   */
  private async ensureColumns(): Promise<void> {
    const rows = await new Promise<Array<{ name: string }>>(
      (resolve, reject) => {
        this.db!.all(
          `PRAGMA table_info(${PROJECT_ITEMS_TABLE_NAME})`,
          (err: Error | null, r: Array<{ name: string }>) =>
            err ? reject(err) : resolve(r)
        );
      }
    );
    const existing = new Set(rows.map((r) => r.name));
    for (const [column, type] of [
      ['work_item_id', 'TEXT'],
      ['assignment_id', 'TEXT'],
      ['domain', 'TEXT'],
      ['requirement_id', 'TEXT'],
    ] as const) {
      if (existing.has(column)) continue;
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `ALTER TABLE ${PROJECT_ITEMS_TABLE_NAME} ADD COLUMN ${column} ${type}`,
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });
    }
  }

  // ─── FTS 同步 ───

  /** P2-1: 同步一条记录到 FTS5（使用 rowid 关联主表） */
  private async _syncFts(
    rowid: number,
    title: string,
    content: string,
    summary?: string
  ): Promise<void> {
    try {
      const tokenizedTitle = bigramTokenize(title);
      const tokenizedContent = bigramTokenize(content);
      const tokenizedSummary = summary ? bigramTokenize(summary) : null;
      // D-8 修复：原实现 fire-and-forget（不等待回调且异常静默吞掉）——高并发下
      // delete 与 FTS 写入乱序时已删除记录残留在 FTS 索引；FTS 表损坏时每次 upsert
      // 静默失败无人知晓。改为等待完成 + 失败记录日志（仍不阻断主流程）。
      await new Promise<void>((resolve) => {
        this.db!.run(
          `INSERT OR REPLACE INTO project_items_fts(rowid, title, content, summary)
           VALUES (?, ?, ?, ?)`,
          rowid,
          tokenizedTitle,
          tokenizedContent,
          tokenizedSummary,
          (err: Error | null) => {
            if (err) {
              logger.warn('FTS 同步失败', {
                projectId: this.projectId,
                error: String(err),
              });
            }
            resolve();
          }
        );
      });
    } catch (e) {
      logger.warn('FTS 同步异常', {
        projectId: this.projectId,
        error: String(e),
      });
    }
  }

  /** P2-1: 从 FTS5 删除一条记录 */
  private async _deleteFts(rowid: number): Promise<void> {
    try {
      // D-8 修复：同上，等待完成 + 失败记录
      await new Promise<void>((resolve) => {
        this.db!.run(
          'DELETE FROM project_items_fts WHERE rowid = ?',
          rowid,
          (err: Error | null) => {
            if (err) {
              logger.warn('FTS 删除失败', {
                projectId: this.projectId,
                error: String(err),
              });
            }
            resolve();
          }
        );
      });
    } catch (e) {
      logger.warn('FTS 删除异常', {
        projectId: this.projectId,
        error: String(e),
      });
    }
  }

  /** P2-1: 获取主表记录的 rowid */
  private async _getRowid(id: string): Promise<number | null> {
    return new Promise<number | null>((resolve, reject) => {
      this.db!.get(
        'SELECT rowid FROM project_items WHERE id = ?',
        id,
        (err: Error | null, row: { rowid: number } | undefined) => {
          if (err) reject(err);
          else resolve(row ? row.rowid : null);
        }
      );
    });
  }

  // ─── CRUD ───

  async upsert(item: ProjectItem): Promise<void> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.upsert');
    span?.setAttribute('projectId', this.projectId);
    try {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          UPSERT_SQL,
          [
            item.id,
            item.projectId,
            item.kind,
            item.type ?? null,
            item.domain ?? null,
            item.requirementId ?? null,
            item.title,
            item.content,
            item.summary ?? null,
            item.sessionId ?? null,
            item.messageId ?? null,
            item.workItemId ?? null,
            item.assignmentId ?? null,
            toJsonStr(item.refIds),
            item.phase ?? null,
            toJsonStr(item.tags),
            item.createdAt,
            item.updatedAt,
          ],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      // P2-1: 同步 FTS5（D-8：改为等待完成，避免 delete 与 FTS 写入乱序残留）
      const rowid = await this._getRowid(item.id);
      if (rowid !== null) {
        await this._syncFts(rowid, item.title, item.content, item.summary);
      }
      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'upsert',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async upsertBatch(items: ProjectItem[]): Promise<void> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.upsert');
    span?.setAttribute('projectId', this.projectId);
    try {
      await new Promise<void>((resolve, reject) => {
        this.db!.run('BEGIN TRANSACTION', (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
      try {
        for (const item of items) {
          await this.upsert(item);
        }
        await new Promise<void>((resolve, reject) => {
          this.db!.run('COMMIT', (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          });
        });
      } catch (e) {
        await new Promise<void>((resolve) => {
          this.db!.run('ROLLBACK', () => resolve());
        });
        throw e;
      }
      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'upsertBatch',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async getById(id: string): Promise<ProjectItem | null> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.get');
    span?.setAttribute('projectId', this.projectId);
    try {
      const result = await new Promise<ProjectItem | null>(
        (resolve, reject) => {
          this.db!.get(
            `SELECT * FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE id = ?`,
            id,
            (err: Error | null, row: ItemRow | undefined) => {
              if (err) reject(err);
              else resolve(row ? rowToItem(row) : null);
            }
          );
        }
      );
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'get',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async list(kind?: ItemKind): Promise<ProjectItem[]> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.list');
    span?.setAttribute('projectId', this.projectId);
    try {
      const sql = kind
        ? `SELECT * FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC`
        : `SELECT * FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE project_id = ? ORDER BY kind, updated_at DESC`;
      const params = kind ? [this.projectId, kind] : [this.projectId];
      const result = await new Promise<ProjectItem[]>((resolve, reject) => {
        this.db!.all(sql, params, (err: Error | null, rows: ItemRow[]) => {
          if (err) reject(err);
          else resolve(rows.map(rowToItem));
        });
      });
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'list',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async listByType(type: string): Promise<ProjectItem[]> {
    this.ensureDb();
    return new Promise<ProjectItem[]>((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE project_id = ? AND type = ? ORDER BY updated_at DESC`,
        this.projectId,
        type,
        (err: Error | null, rows: ItemRow[]) => {
          if (err) reject(err);
          else resolve(rows.map(rowToItem));
        }
      );
    });
  }

  async search(query: string, limit = 20): Promise<ProjectItem[]> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.search');
    span?.setAttribute('projectId', this.projectId);
    try {
      const safeLimit = normalizeSearchLimit(limit);
      // P2-1 / P3-3: FTS5 JOIN 查询，保留 rank 排序
      const tokenizedQuery = bigramTokenize(query);
      if (tokenizedQuery) {
        try {
          // E-6 修复：FTS5 MATCH 特殊字符转义——bigramTokenize 会保留 `"` `*` `(` `OR`
          // 等 FTS 语法字符，未转义会导致语法错误降级。把每个 token 包成双引号短语
          //（内部双引号按 FTS5 规则翻倍转义），做字面短语匹配。
          const safeFtsQuery = tokenizedQuery
            .split(/\s+/)
            .filter(Boolean)
            .map((t) => `"${t.replace(/"/g, '""')}"`)
            .join(' ');
          const ftsRows = await new Promise<ItemRow[]>((resolve, reject) => {
            this.db!.all(
              `SELECT pi.* FROM ${PROJECT_ITEMS_TABLE_NAME} pi
               JOIN project_items_fts fts ON pi.rowid = fts.rowid
               WHERE project_items_fts MATCH ?
               ORDER BY rank
               LIMIT ?`,
              safeFtsQuery,
              safeLimit,
              (err: Error | null, rows: ItemRow[]) => {
                if (err) reject(err);
                else resolve(rows ?? []);
              }
            );
          });
          if (ftsRows.length > 0) {
            span?.setStatus({ code: SpanStatusCode.OK });
            return ftsRows.map(rowToItem);
          }
        } catch {
          /* FTS 不可用，降级 */
        }
      }

      // LIKE 降级（E-6：%/_/ 是 LIKE 通配符，未转义时 `%` 会匹配全部——转义 + ESCAPE）
      const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
      const likePattern = `%${escapeLike(query)}%`;
      const result = await new Promise<ProjectItem[]>((resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${PROJECT_ITEMS_TABLE_NAME}
           WHERE project_id = ?
             AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')
           ORDER BY updated_at DESC
           LIMIT ?`,
          this.projectId,
          likePattern,
          likePattern,
          likePattern,
          safeLimit,
          (err: Error | null, rows: ItemRow[]) => {
            if (err) reject(err);
            else resolve(rows.map(rowToItem));
          }
        );
      });
      span?.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'search',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async delete(id: string): Promise<void> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.delete');
    span?.setAttribute('projectId', this.projectId);
    try {
      // P2-1: 先查 rowid 用于 FTS 同步删除
      const rowid = await this._getRowid(id);
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE id = ?`,
          id,
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      if (rowid !== null) {
        // D-8：FTS 删除等待完成（原 fire-and-forget 可能与后续 upsert 乱序 → 残留）
        await this._deleteFts(rowid);
      }
      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'delete',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async deleteAll(): Promise<void> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.deleteAll');
    span?.setAttribute('projectId', this.projectId);
    try {
      // 同步清理 FTS 索引行（FTS 不可用时不阻断主表清空）
      await new Promise<void>((resolve) => {
        this.db!.run(
          `DELETE FROM project_items_fts WHERE rowid IN (
             SELECT rowid FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE project_id = ?
           )`,
          this.projectId,
          (err: Error | null) => {
            if (err) {
              logger.warn('FTS 批量删除失败', {
                projectId: this.projectId,
                error: String(err),
              });
            }
            resolve();
          }
        );
      });
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${PROJECT_ITEMS_TABLE_NAME} WHERE project_id = ?`,
          this.projectId,
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      span?.setStatus({ code: SpanStatusCode.OK });
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'deleteAll',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  // ─── S2 迁移 ───

  needsMigration(): boolean {
    const projDir = join(this.dataDir, 'projects', this.projectId);
    return (
      existsSync(join(projDir, 'rules.md')) ||
      existsSync(join(projDir, 'artifacts.json')) ||
      existsSync(join(projDir, 'summaries.json'))
    );
  }

  async migrateFromLegacy(): Promise<{ migrated: number }> {
    this.ensureDb();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('ProjectItemStore.migrateFromLegacy');
    span?.setAttribute('projectId', this.projectId);
    try {
      const projDir = join(this.dataDir, 'projects', this.projectId);
      let migrated = 0;

      // 迁移 rules.md（与 ProjectContextService.parseLines 同口径：支持单行 ### [type] 内容）
      const rulesPath = join(projDir, 'rules.md');
      if (existsSync(rulesPath)) {
        try {
          const content = readFileSync(rulesPath, 'utf-8');
          // E-10 修复：rules.md 无内嵌时间戳，用文件修改时间作为条目 createdAt 近似值，
          // 避免全部重置为迁移时刻导致前端时间线排序错乱（artifacts/summaries 迁移已保留原时间）。
          const rulesMtime = statSync(rulesPath).mtime.toISOString();
          const entries = ProjectContextService.parseLines(content.split('\n'));
          for (const entry of entries) {
            const itemId = `mig_ctx_${entry.type}_${migrated}`;
            await this.upsert({
              id: itemId,
              projectId: this.projectId,
              kind: 'context',
              type: entry.type,
              domain: entry.domain,
              title: entry.content,
              content: entry.content,
              createdAt: rulesMtime,
              updatedAt: rulesMtime,
            });
            migrated++;
          }
          try {
            renameSync(rulesPath, rulesPath + '.bak');
          } catch {
            /* ok */
          }
        } catch (e) {
          logger.warn('迁移 rules.md 失败', {
            projectId: this.projectId,
            error: (e as Error)?.message ?? String(e),
          });
        }
      }

      // 迁移 artifacts.json
      const artifactsPath = join(projDir, 'artifacts.json');
      if (existsSync(artifactsPath)) {
        try {
          const raw = readFileSync(artifactsPath, 'utf-8');
          const artifacts: Array<{
            id?: string;
            kind?: unknown;
            title?: string;
            content?: unknown;
            description?: unknown;
            createdAt?: string;
            sessionId?: unknown;
            refId?: unknown;
            workItemId?: unknown;
            assignmentId?: unknown;
            requirementId?: unknown;
          }> = JSON.parse(raw);

          for (let i = 0; i < artifacts.length; i++) {
            const a = artifacts[i];
            const artifactContent =
              typeof a.content === 'string'
                ? a.content
                : typeof a.description === 'string'
                  ? a.description
                  : '';
            await this.upsert({
              id: a.id ?? `mig_art_${i}`,
              projectId: this.projectId,
              kind: 'artifact',
              type: a.kind === 'input' ? 'artifact_input' : 'artifact',
              title: a.title ?? '未命名成果',
              content: artifactContent,
              sessionId: optionalString(a.sessionId),
              messageId: optionalString(a.refId),
              workItemId: optionalString(a.workItemId),
              assignmentId: optionalString(a.assignmentId),
              requirementId: optionalString(a.requirementId),
              createdAt: a.createdAt ?? new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
            migrated++;
          }
          try {
            renameSync(artifactsPath, artifactsPath + '.bak');
          } catch {
            /* ok */
          }
        } catch (e) {
          logger.warn('迁移 artifacts.json 失败', {
            projectId: this.projectId,
            error: (e as Error)?.message ?? String(e),
          });
        }
      }

      // P2-3: 迁移 summaries.json
      const summariesPath = join(projDir, 'summaries.json');
      if (existsSync(summariesPath)) {
        try {
          const raw = readFileSync(summariesPath, 'utf-8');
          const summaries: Array<{
            id?: string;
            type?: string;
            title?: string;
            content?: string;
            summary?: string;
            sessionId?: string;
            createdAt?: string;
          }> = JSON.parse(raw);

          for (let i = 0; i < summaries.length; i++) {
            const s = summaries[i];
            const summaryContent =
              typeof s.content === 'string' ? s.content : JSON.stringify(s);
            const summaryTitle =
              typeof s.title === 'string' && s.title
                ? s.title
                : typeof s.summary === 'string' && s.summary
                  ? s.summary.slice(0, 80)
                  : '阶段性小结';
            await this.upsert({
              id: s.id ?? `mig_sum_${i}`,
              projectId: this.projectId,
              kind: 'context',
              type: 'summary',
              title: summaryTitle,
              content: summaryContent,
              sessionId:
                typeof s.sessionId === 'string' ? s.sessionId : undefined,
              createdAt: s.createdAt ?? new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });
            migrated++;
          }
          try {
            renameSync(summariesPath, summariesPath + '.bak');
          } catch {
            /* ok */
          }
        } catch (e) {
          logger.warn('迁移 summaries.json 失败', {
            projectId: this.projectId,
            error: (e as Error)?.message ?? String(e),
          });
        }
      }

      // P2-1: 迁移完成后重建 FTS 索引（兜底，单条 upsert 已同步）
      try {
        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            `INSERT INTO project_items_fts(project_items_fts)
             VALUES ('rebuild')`,
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      } catch {
        /* FTS rebuild 失败不影响迁移结果 */
      }

      // 方案九（防复发）：迁移后自检 —— 若声明迁移了数据但读取不到任何记录，
      // 说明迁移未落地（"迁移做了一半"），立即告警。原文件已保留 .bak 作为双保险。
      if (migrated > 0) {
        try {
          const check = await this.list();
          if (check.length === 0) {
            logger.error('S2 迁移自检失败：迁移后读取不到任何数据', {
              projectId: this.projectId,
              migrated,
            });
          }
        } catch (e) {
          logger.warn('S2 迁移自检异常', {
            projectId: this.projectId,
            error: (e as Error)?.message ?? String(e),
          });
        }
      }

      logger.info('S2 迁移完成', { projectId: this.projectId, migrated });
      span?.setStatus({ code: SpanStatusCode.OK });
      return { migrated };
    } catch (e) {
      void handleError(e, {
        module: 'workspace:ProjectItemStore',
        action: 'migrateFromLegacy',
      });
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(e) });
      throw e;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
