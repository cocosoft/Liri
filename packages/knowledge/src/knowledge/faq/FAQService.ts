// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FAQService — FAQ 条目管理服务
 *
 * 提供 FAQ 的 CRUD、去重、搜索能力。
 * 数据存储在 faq_entries 表中（租户级 DB）。
 *
 * **归属（2026-10-25，租户级 DB §6.1）**：与 RuleStore / RecordStore / LineageStore /
 * SourceChunkStore 同口径 —— 库按**租户**分（`tenants/<t>/app.db`），租户内按
 * `owner_key`（`<tenant>:<user>`）行级隔离。FAQ id 是随机 UUID（`faq_${randomUUID()}`）
 * **非内容派生** ⇒ 保持单列 PK（跨用户 PK 碰撞不可能）；去重语义 = 同 `content_hash` +
 * `knowledge_base` + **同 owner** 才判重复（跨用户同内容互不误伤）。旧库（ALTER 补列）
 * 存量行落 `local:local` 归属。请求作用域读写走 `getFAQService()`（每次按当前身份解析单例）。
 */

import { createHash, randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { handleError } from '@openliri/infra/error';
import { Database } from '@openliri/infra/external';
import { SimpleMutex } from '@openliri/kernel';
import { resolveTenantDbPath } from '@openliri/infra/environment';
import { escapeLikePattern } from '../search/routerText';
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
import type { FAQEntry, FAQSearchParams, FAQImportReport } from './types';
import { ensureFaqSchema } from './faqSchema';
import { parseFaqRow, parseFaqStringArray } from './faqRows';

const logger = getLogger('knowledge:faq');

/** 分页/搜索条数收敛：有限数 floor 后钳制 [1,200]，非法值回退默认 */
function safeLimit(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n)
    ? Math.min(200, Math.max(1, Math.floor(n)))
    : fallback;
}

/** 分页偏移收敛：有限数 floor 后 >=0，非法值回退 0 */
function safeOffset(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/** tags/similarQuestions 归一化：仅接受字符串数组，过滤非字符串与空白项 */
function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

/** FAQ 条目表名 */
export const FAQ_TABLE = 'faq_entries';

/** Promise 封装的 db.get */
function dbGet<T = Record<string, unknown>>(
  db: Database,
  sql: string,
  ...params: unknown[]
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err: Error | null, row: T | undefined) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

/** Promise 封装的 db.all */
function dbAll<T = Record<string, unknown>>(
  db: Database,
  sql: string,
  ...params: unknown[]
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err: Error | null, rows: T[]) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

export class FAQService {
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

  /** 初始化数据库连接和表（幂等 + 并发安全） */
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

    await ensureFaqSchema(this.db, this.dbMutex, FAQ_TABLE);

    logger.info('FAQ 表初始化完成');
  }

  /** 当前身份归属键（本地 ⇒ `local:local`；租户 ⇒ `<tenant>:<user>`） */
  private owner(): string {
    return getRequestPrincipalKey();
  }

  private computeHash(question: string, answer: string): string {
    return createHash('sha256')
      .update(`${question}\n${answer}`)
      .digest('hex')
      .substring(0, 32);
  }

  /** 创建 FAQ 条目 */
  async create(params: {
    knowledgeBaseName: string;
    question: string;
    answer: string;
    similarQuestions?: string[];
    tags?: string[];
    category?: string;
    recommended?: boolean;
  }): Promise<FAQEntry> {
    if (
      !params ||
      typeof params !== 'object' ||
      typeof params.knowledgeBaseName !== 'string' ||
      typeof params.question !== 'string' ||
      typeof params.answer !== 'string' ||
      // issue #2529：空白字符串也视为缺失必填字段
      params.knowledgeBaseName.trim().length === 0 ||
      params.question.trim().length === 0 ||
      params.answer.trim().length === 0
    ) {
      throw new Error('knowledgeBaseName, question and answer are required');
    }
    await this.init();
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('knowledge.faq.create');

    try {
      const now = Date.now();
      const hash = this.computeHash(params.question, params.answer);
      const owner = this.owner();

      const existing = await dbGet<{ id: string }>(
        this.db!,
        `SELECT id FROM ${FAQ_TABLE} WHERE content_hash = ? AND knowledge_base = ? AND owner_key = ?`,
        hash,
        params.knowledgeBaseName,
        owner
      );

      if (existing) {
        throw Object.assign(new Error('FAQ 条目重复'), {
          code: 'KNOWLEDGE_FAQ_DUPLICATE',
        });
      }

      const id = `faq_${randomUUID().slice(0, 8)}`;
      const entry: FAQEntry = {
        id,
        knowledgeBaseName: params.knowledgeBaseName,
        question: params.question,
        answer: params.answer,
        similarQuestions: normalizeStringArray(params.similarQuestions),
        tags: normalizeStringArray(params.tags),
        category: typeof params.category === 'string' ? params.category : '',
        enabled: true,
        recommended:
          typeof params.recommended === 'boolean' ? params.recommended : false,
        contentHash: hash,
        embeddingStatus: 'pending',
        createdAt: now,
        updatedAt: now,
      };

      await this.dbMutex.run<void>(() => {
        return new Promise((resolve, reject) => {
          this.db!.run(
            `INSERT INTO ${FAQ_TABLE} (id, owner_key, knowledge_base, question, similar_questions, answer, tags, category, enabled, recommended, content_hash, embedding_status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.id,
              owner,
              entry.knowledgeBaseName,
              entry.question,
              JSON.stringify(entry.similarQuestions),
              entry.answer,
              JSON.stringify(entry.tags),
              entry.category,
              entry.enabled ? 1 : 0,
              entry.recommended ? 1 : 0,
              entry.contentHash,
              entry.embeddingStatus,
              entry.createdAt,
              entry.updatedAt,
            ],
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      });

      logger.info('FAQ 条目创建成功', { id });
      return entry;
    } catch (err) {
      void handleError(err, { module: 'knowledge:faq', action: 'create' });
      throw err;
    } finally {
      otel.endSpanSafe(span);
    }
  }

  /** 更新 FAQ 条目（他人条目等同不存在，不改动） */
  async update(
    id: string,
    params: Partial<
      Pick<
        FAQEntry,
        | 'question'
        | 'answer'
        | 'similarQuestions'
        | 'tags'
        | 'category'
        | 'enabled'
        | 'recommended'
      >
    >
  ): Promise<FAQEntry | null> {
    if (!params || typeof params !== 'object') return this.getById(id);
    await this.init();
    const owner = this.owner();
    const existing = await dbGet<Record<string, unknown>>(
      this.db!,
      `SELECT * FROM ${FAQ_TABLE} WHERE id = ? AND owner_key = ?`,
      id,
      owner
    );
    if (!existing) return null;

    // issue #2529：显式提交空白 question/answer 拒绝更新
    if (
      (typeof params.question === 'string' &&
        params.question.trim().length === 0) ||
      (typeof params.answer === 'string' && params.answer.trim().length === 0)
    ) {
      throw new Error('knowledgeBaseName, question and answer are required');
    }
    const question =
      typeof params.question === 'string'
        ? params.question
        : (existing.question as string);
    const answer =
      typeof params.answer === 'string'
        ? params.answer
        : (existing.answer as string);
    const hash = this.computeHash(question, answer);
    // issue #2211：更新也执行同 owner/knowledgeBase 重复校验
    const duplicate = await dbGet<{ id: string }>(
      this.db!,
      `SELECT id FROM ${FAQ_TABLE} WHERE content_hash = ? AND knowledge_base = ? AND owner_key = ? AND id != ?`,
      hash,
      existing.knowledge_base as string,
      owner,
      id
    );
    if (duplicate) {
      throw Object.assign(new Error('FAQ 条目重复'), {
        code: 'KNOWLEDGE_FAQ_DUPLICATE',
      });
    }
    const now = Date.now();

    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.run(
          `UPDATE ${FAQ_TABLE} SET question=?, answer=?, similar_questions=?, tags=?, category=?, enabled=?, recommended=?, content_hash=?, updated_at=? WHERE id=? AND owner_key=?`,
          [
            question,
            answer,
            JSON.stringify(
              params.similarQuestions !== undefined
                ? normalizeStringArray(params.similarQuestions)
                : parseFaqStringArray(existing.similar_questions)
            ),
            JSON.stringify(
              params.tags !== undefined
                ? normalizeStringArray(params.tags)
                : parseFaqStringArray(existing.tags)
            ),
            typeof params.category === 'string'
              ? params.category
              : existing.category,
            typeof params.enabled === 'boolean'
              ? params.enabled
                ? 1
                : 0
              : existing.enabled,
            typeof params.recommended === 'boolean'
              ? params.recommended
                ? 1
                : 0
              : existing.recommended,
            hash,
            now,
            id,
            owner,
          ],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });

    return this.getById(id);
  }

  /** 获取单个条目（他人条目等同不存在） */
  async getById(id: string): Promise<FAQEntry | null> {
    await this.init();
    const row = await dbGet<Record<string, unknown>>(
      this.db!,
      `SELECT * FROM ${FAQ_TABLE} WHERE id = ? AND owner_key = ?`,
      id,
      this.owner()
    );
    return row ? parseFaqRow(row) : null;
  }

  /** 列出条目（分页；只列当前归属者） */
  async list(params: {
    knowledgeBaseName: string;
    category?: string;
    enabledOnly?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<FAQEntry[]> {
    if (!params || typeof params !== 'object') return [];
    if (typeof params.knowledgeBaseName !== 'string') return [];
    await this.init();
    let sql = `SELECT * FROM ${FAQ_TABLE} WHERE knowledge_base = ? AND owner_key = ?`;
    const args: unknown[] = [params.knowledgeBaseName, this.owner()];
    if (typeof params.category === 'string' && params.category) {
      sql += ' AND category = ?';
      args.push(params.category);
    }
    if (params.enabledOnly) {
      sql += ' AND enabled = 1';
    }
    sql += ' ORDER BY recommended DESC, updated_at DESC';
    const limit = safeLimit(params.limit, 50);
    const offset = safeOffset(params.offset);
    sql += ` LIMIT ${limit} OFFSET ${offset}`;
    const rows = await dbAll<Record<string, unknown>>(this.db!, sql, ...args);
    return rows.map((r) => parseFaqRow(r));
  }

  /** 统计数量（只统计当前归属者） */
  async count(knowledgeBaseName: string, enabledOnly = false): Promise<number> {
    if (typeof knowledgeBaseName !== 'string') return 0;
    await this.init();
    let sql = `SELECT COUNT(*) as cnt FROM ${FAQ_TABLE} WHERE knowledge_base = ? AND owner_key = ?`;
    const args: unknown[] = [knowledgeBaseName, this.owner()];
    if (enabledOnly) sql += ' AND enabled = 1';
    const row = await dbGet<{ cnt: number }>(this.db!, sql, ...args);
    return row?.cnt ?? 0;
  }

  /** 删除条目（只删当前归属者；他人的等同不存在） */
  async delete(id: string): Promise<boolean> {
    await this.init();
    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${FAQ_TABLE} WHERE id = ? AND owner_key = ?`,
          [id, this.owner()],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
    return true;
  }

  /** 批量删除（只删当前归属者） */
  async deleteBatch(ids: string[]): Promise<number> {
    if (!Array.isArray(ids)) return 0;
    const safeIds = ids.filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
    if (safeIds.length === 0) return 0;
    await this.init();
    const placeholders = safeIds.map(() => '?').join(',');
    let changes = 0;
    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${FAQ_TABLE} WHERE id IN (${placeholders}) AND owner_key = ?`,
          [...safeIds, this.owner()],
          function (this: { changes?: number }, err: Error | null) {
            if (err) reject(err);
            else {
              changes = Number(this?.changes ?? 0);
              resolve();
            }
          }
        );
      });
    });
    return changes;
  }

  /** 关键词搜索（只搜当前归属者） */
  async search(params: FAQSearchParams): Promise<FAQEntry[]> {
    if (!params || typeof params !== 'object') return [];
    await this.init();
    if (typeof params.query !== 'string') return [];
    const tokens = params.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    let sql = `SELECT * FROM ${FAQ_TABLE} WHERE enabled = 1 AND owner_key = ?`;
    const args: unknown[] = [this.owner()];
    const conds = tokens.map(
      () =>
        "(LOWER(question) LIKE ? ESCAPE '\\' OR LOWER(answer) LIKE ? ESCAPE '\\')"
    );
    for (const t of tokens) {
      const like = `%${escapeLikePattern(t)}%`;
      args.push(like, like);
    }
    sql += ` AND (${conds.join(' AND ')})`;

    if (
      typeof params.knowledgeBaseName === 'string' &&
      params.knowledgeBaseName
    ) {
      sql += ' AND knowledge_base = ?';
      args.push(params.knowledgeBaseName);
    }
    if (typeof params.category === 'string' && params.category) {
      sql += ' AND category = ?';
      args.push(params.category);
    }

    sql += ` ORDER BY recommended DESC LIMIT ${safeLimit(params.topK, 10)}`;
    const rows = await dbAll<Record<string, unknown>>(this.db!, sql, ...args);
    return rows.map((r) => parseFaqRow(r));
  }

  /** 批量导入 */
  async importBatch(
    knowledgeBaseName: string,
    rows: Array<{
      question: string;
      similar_questions?: string;
      answer: string;
      tags?: string;
      category?: string;
    }>
  ): Promise<FAQImportReport> {
    const rawRows: unknown[] = Array.isArray(rows) ? rows : [];
    const report: FAQImportReport = {
      total: rawRows.length,
      imported: 0,
      skipped: 0,
      failed: 0,
      errors: [],
    };
    if (rawRows.length === 0) return report;
    await this.init();
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i] as {
        question: string;
        similar_questions?: string;
        answer: string;
        tags?: string;
        category?: string;
      } | null;
      if (!r || typeof r !== 'object') {
        report.failed++;
        report.errors.push({ row: i + 1, error: '行格式非法' });
        continue;
      }
      try {
        if (
          typeof r.question !== 'string' ||
          typeof r.answer !== 'string' ||
          r.question.trim().length === 0 ||
          r.answer.trim().length === 0
        ) {
          throw new Error('question and answer are required');
        }
        await this.create({
          knowledgeBaseName,
          question: r.question,
          answer: r.answer,
          similarQuestions:
            typeof r.similar_questions === 'string' && r.similar_questions
              ? r.similar_questions
                  .split('|')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
          tags:
            typeof r.tags === 'string' && r.tags
              ? r.tags
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
          category: typeof r.category === 'string' ? r.category : '',
        });
        report.imported++;
      } catch (err) {
        if ((err as { code?: string })?.code === 'KNOWLEDGE_FAQ_DUPLICATE')
          report.skipped++;
        else {
          report.failed++;
          report.errors.push({ row: i + 1, error: (err as Error).message });
        }
      }
    }
    logger.info('FAQ 批量导入完成', report);
    return report;
  }

  /** 获取分类列表（只列当前归属者） */
  async getCategories(knowledgeBaseName: string): Promise<string[]> {
    if (typeof knowledgeBaseName !== 'string') return [];
    await this.init();
    const rows = await dbAll<{ category: string }>(
      this.db!,
      `SELECT DISTINCT category FROM ${FAQ_TABLE} WHERE knowledge_base = ? AND owner_key = ? AND category != '' ORDER BY category`,
      knowledgeBaseName,
      this.owner()
    );
    return rows.map((r) => r.category);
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
 * 请求作用域 FAQService 单例（2026-10-25，租户级 DB §6.1）
 *
 * 显式 dbPath 按路径分桶（测试隔离），不与默认/租户单例混用。
 * 本地身份 ⇒ 模块级单例（惰性不锁库）；已认证身份 ⇒ 按 `principalKeyOf(principal)`
 * 分桶（同租户同用户共享连接），`registerScopedResource` 删租户/退出时释放。
 */
const localInstance = new FAQService();
const scopedInstances = new Map<string, FAQService>();
const explicitInstances = new Map<string, FAQService>();

export function getFAQService(dbPath?: string): FAQService {
  if (dbPath) {
    let inst = explicitInstances.get(dbPath);
    if (!inst) {
      inst = new FAQService(dbPath);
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
    const created = new FAQService();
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
export function resetFAQServiceScopedForTest(): void {
  scopedInstances.clear();
  explicitInstances.clear();
}
