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
 * 通用图引擎 — KnowledgeGraph
 *
 * 职责：实体间关联关系的存储、查询、遍历。
 * 基于 SQLite（统一 app.db），表名前缀 kg_。
 * 写操作受 SimpleMutex 保护，防止并发 WAL 锁冲突。
 *
 * Domain-First 支持：
 *   - kg_edges 表包含 domain 列，用于按域隔离
 *   - generateEntityId() 生成 {domain}:{kind}:{slug} 格式 ID
 *   - cleanupOrphans() 清理悬挂边
 */

import { Database } from '@openliri/infra/external';
import { randomUUID } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { resolveTenantDbPath } from '@openliri/infra/environment';
// 租户级 DB（基础设施专项 §6.1 期 3）：库按**租户**分，用户靠 `owner_key` 行级隔离
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import { SimpleMutex } from '@openliri/kernel';
import type { EdgeSchema } from '../schema/SchemaLoader';
import { normalizeRelationType, validateEdgeAgainstSchemas } from './ontology';
import { KG_EDGES_TABLE, ensureKgEdgesSchema } from './kgSchema';
export { KG_EDGES_TABLE } from './kgSchema';
import { generateEntityId, parseEntityId } from './entityId';
import { edgeRowToEdge, cleanupOrphanEdges } from './kgMaintenance';

const logger = getLogger('knowledge:graph:knowledgeGraph');

/**
 * 边记录接口
 */
export interface Edge {
  /** 边唯一标识 */
  id: string;
  /** 源实体 ID */
  from: string;
  /** 目标实体 ID */
  to: string;
  /** 关系类型（写入时已规范化为规范名，见 `normalizeRelationType`） */
  type: string;
  /** 方向：directed（有向）| symmetric（对称） */
  direction: 'directed' | 'symmetric';
  /** 所属域（Domain-First 隔离用，可选） */
  domain?: string;
  /** 自定义属性 */
  attributes: Record<string, unknown>;
  /** 创建时间戳 */
  createdAt: number;
  /** 更新时间戳 */
  updatedAt: number;
}

/**
 * `kg_edges` 表**行的列形状**。
 *
 * 驱动层 `Database.all/get` 的回参声明为 `any` ⇒ 在此按**表结构**收窄，
 * 替代原 `(row: any)` / `params: any[]` 标注（建表见 `init()` 的 CREATE TABLE）。
 */
interface KgEdgeRow {
  edge_id: string;
  from_id: string;
  to_id: string;
  edge_type: string;
  direction: Edge['direction'];
  domain?: string | null;
  attributes?: string | Record<string, unknown> | null;
  created_at: number;
  updated_at: number;
}

/** `cleanupOrphans` 只取三列的行 */
interface OrphanEdgeRow {
  edge_id: string;
  from_id: string;
  to_id: string;
}

/** 聚合查询行（`SELECT COUNT(*) AS count`） */
interface CountRow {
  count?: number;
}

/** 分组聚合行（`SELECT edge_type, COUNT(*) AS count … GROUP BY`） */
interface EdgeTypeCountRow {
  edge_type: string;
  count: number;
}

/**
 * 边查询过滤器
 */
export interface EdgeQuery {
  /** 按实体 ID 过滤 */
  entityId?: string;
  /** 按实体 slug 后缀过滤（匹配 from/to 的 `:slug` 或全等 slug，大小写不敏感） */
  entitySuffix?: string;
  /** 方向（仅当 entityId 指定时有效） */
  direction?: 'outgoing' | 'incoming' | 'both';
  /** 按关系类型过滤 */
  type?: string;
  /** 源实体 */
  from?: string;
  /** 目标实体 */
  to?: string;
  /** 按域过滤（Domain-First） */
  domain?: string;
  /** 最大返回数 */
  limit?: number;
}

/**
 * 图统计信息
 */
export interface GraphStats {
  /** 总边数 */
  totalEdges: number;
  /** 每种关系类型的边数 */
  byType: Record<string, number>;
  /** 总实体数（from + to 去重） */
  totalEntities: number;
}

/**
 * 知识图谱引擎
 * 提供边的 CRUD、查询遍历和导出能力
 */
export class KnowledgeGraph {
  private db: Database | null = null;
  private dbPath: string;
  private dbMutex = new SimpleMutex();
  /** 可选的关系类型 schema 映射，用于 addEdge 校验 */
  private edgeSchemas?: Map<string, EdgeSchema>;
  /** 可选的已声明实体种类，用于端点校验时跳过未声明 kind（见 ontology.ts） */
  private entityKinds?: ReadonlySet<string>;

  /**
   * @param dbPath 显式库路径（测试/特定装配用）；缺省**按当前身份**解析
   *   —— 租户级库（§6.1）：本地身份 ⇒ 共享 `app.db`（零变更）；已认证身份 ⇒
   *   `tenants/<t>/app.db`（用户靠 `owner_key` 行级隔离）。
   *   本类实例由调用方按需 `new`（非进程单例）⇒ 在创建它的作用域内解析路径即安全。
   */
  constructor(dbPath: string = resolveTenantDbPath()) {
    this.dbPath = dbPath;
  }

  /** 当前写入/查询的归属键（本地 ⇒ `local:local`） */
  private owner(): string {
    return getRequestPrincipalKey();
  }

  /**
   * 设置关系类型 schema 映射
   * 设置后，addEdge 会自动校验 edge.type 和端点类型是否合法
   * （未知关系类型 / 端点 kind 与 schema 不符 ⇒ 抛 `KG_INVALID_EDGE_TYPE` / `KG_INVALID_EDGE_ENDPOINT`）
   *
   * @param schemas 从 SchemaLoader.loadEdges() 获取的 edge schema 映射
   * @param entityKinds 已声明实体种类（`loadEntities()` 的 keys）。提供后，
   *   端点 kind 不在其中 ⇒ 跳过端点校验（避免误杀 `wiki` 等非 schema 实体）
   */
  setEdgeSchemas(
    schemas: Map<string, EdgeSchema>,
    entityKinds?: ReadonlySet<string>
  ): void {
    this.edgeSchemas = schemas;
    this.entityKinds = entityKinds;
  }

  /**
   * 初始化数据库连接并创建表
   */
  async init(): Promise<void> {
    if (this.db) return;

    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(this.dbPath, (err: Error | null) => {
        if (err) reject(err);
        else resolve(db);
      });
    });

    await this.createTables();
    logger.info('知识图谱数据库已初始化');
  }

  /**
   * 创建 kg_edges 表及其索引
   * Domain-First: 新增 domain 列，通过 ALTER TABLE 迁移已有数据
   */
  private async createTables(): Promise<void> {
    if (!this.db)
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.DATABASE,
        ErrorSeverity.HIGH
      );
    await ensureKgEdgesSchema(this.db, this.dbMutex);
  }
  /**
   * 添加一条边
   * @param edge 边数据（不含 id/createdAt/updatedAt）
   * @returns 完整 Edge 对象
   */
  async addEdge(edge: {
    from: string;
    to: string;
    type: string;
    direction?: 'directed' | 'symmetric';
    domain?: string;
    attributes?: Record<string, unknown>;
  }): Promise<Edge> {
    if (!edge || typeof edge !== 'object') {
      throw new Error('invalid edge: edge object is required');
    }
    const from = typeof edge.from === 'string' ? edge.from.trim() : '';
    const to = typeof edge.to === 'string' ? edge.to.trim() : '';
    if (!from || !to) {
      throw new Error('invalid edge: from and to must be non-empty strings');
    }
    if (!this.db) await this.init();

    // 关系名规范化（D8）：别名/大小写/空格/连字符统一到规范名 ⇒ 同一事实只有一种写法
    const type = normalizeRelationType(edge.type);

    // 本体校验（仅在调用方注册 schema 后生效）：未知关系类型 / 端点 kind 不符 ⇒ 拒绝
    if (this.edgeSchemas) {
      const verdict = validateEdgeAgainstSchemas(
        this.edgeSchemas,
        { type, from, to },
        this.entityKinds
      );
      if (!verdict.ok) {
        throw new AppError(
          verdict.message,
          ErrorCategory.VALIDATION,
          ErrorSeverity.HIGH,
          verdict.code,
          { module: 'KnowledgeGraph', ...verdict.detail }
        );
      }
    }

    const now = Date.now();
    const fullEdge: Edge = {
      id: `edge_${randomUUID().slice(0, 8)}_${now}`,
      from,
      to,
      type,
      direction: edge.direction === 'symmetric' ? 'symmetric' : 'directed',
      domain: typeof edge.domain === 'string' ? edge.domain : '',
      attributes:
        edge.attributes &&
        typeof edge.attributes === 'object' &&
        !Array.isArray(edge.attributes)
          ? edge.attributes
          : {},
      createdAt: now,
      updatedAt: now,
    };

    const ownerKey = this.owner();
    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        // 去重：同一 (from,to,type,domain,owner) 视为同一事实 ⇒ 更新而非重复插入
        this.db!.get(
          `SELECT * FROM ${KG_EDGES_TABLE}
            WHERE from_id = ? AND to_id = ? AND edge_type = ? AND domain = ? AND owner_key = ?
            LIMIT 1`,
          [
            fullEdge.from,
            fullEdge.to,
            fullEdge.type,
            fullEdge.domain,
            ownerKey,
          ],
          (selectErr: Error | null, existing: KgEdgeRow | null) => {
            if (selectErr) {
              reject(selectErr);
              return;
            }
            if (existing) {
              // 复用既有边 id/created_at，仅刷新属性与更新时间
              fullEdge.id = existing.edge_id;
              fullEdge.createdAt = existing.created_at;
              this.db!.run(
                `UPDATE ${KG_EDGES_TABLE}
                    SET direction = ?, attributes = ?, updated_at = ?
                  WHERE edge_id = ? AND owner_key = ?`,
                [
                  fullEdge.direction,
                  JSON.stringify(fullEdge.attributes),
                  fullEdge.updatedAt,
                  fullEdge.id,
                  ownerKey,
                ],
                (updateErr: Error | null) => {
                  if (updateErr) reject(updateErr);
                  else resolve();
                }
              );
              return;
            }
            this.db!.run(
              `INSERT INTO ${KG_EDGES_TABLE} (edge_id, from_id, to_id, edge_type, direction, domain, attributes, created_at, updated_at, owner_key)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                fullEdge.id,
                fullEdge.from,
                fullEdge.to,
                fullEdge.type,
                fullEdge.direction,
                fullEdge.domain,
                JSON.stringify(fullEdge.attributes),
                fullEdge.createdAt,
                fullEdge.updatedAt,
                ownerKey,
              ],
              (insertErr: Error | null) => {
                if (insertErr) reject(insertErr);
                else resolve();
              }
            );
          }
        );
      });
    });

    return fullEdge;
  }

  /**
   * 根据 ID 获取单条边
   */
  async getEdge(id: string): Promise<Edge | null> {
    if (!this.db) await this.init();

    return new Promise((resolve, reject) => {
      this.db!.get(
        `SELECT * FROM ${KG_EDGES_TABLE} WHERE edge_id = ? AND owner_key = ?`,
        [id, this.owner()],
        (err, row: KgEdgeRow | null) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(row ? edgeRowToEdge(row) : null);
        }
      );
    });
  }

  /**
   * 删除一条边
   */
  async deleteEdge(id: string): Promise<void> {
    if (!this.db) await this.init();

    await this.dbMutex.run<void>(() => {
      return new Promise((resolve, reject) => {
        this.db!.run(
          `DELETE FROM ${KG_EDGES_TABLE} WHERE edge_id = ? AND owner_key = ?`,
          [id, this.owner()],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
    });
  }

  /**
   * 查询边，支持按实体、方向、类型过滤
   */
  async queryEdges(filters: EdgeQuery): Promise<Edge[]> {
    filters = (
      filters && typeof filters === 'object' ? filters : {}
    ) as EdgeQuery;
    if (!this.db) await this.init();

    const conditions: string[] = ['owner_key = ?'];
    const params: unknown[] = [this.owner()];
    const entityId =
      typeof filters.entityId === 'string' ? filters.entityId : '';
    const fromFilter = typeof filters.from === 'string' ? filters.from : '';
    const toFilter = typeof filters.to === 'string' ? filters.to : '';
    const typeFilter = typeof filters.type === 'string' ? filters.type : '';
    const domainFilter =
      typeof filters.domain === 'string' ? filters.domain : '';
    // issue #2532：direction 白名单归一（大小写不敏感；非法值按默认 outgoing）
    const rawDirection =
      typeof filters.direction === 'string'
        ? filters.direction.trim().toLowerCase()
        : '';
    const normalizedDirection: 'outgoing' | 'incoming' | 'both' =
      rawDirection === 'incoming' || rawDirection === 'both'
        ? rawDirection
        : 'outgoing';

    // 按实体 ID + 方向过滤（both 必须是 OR，不能与自身同时 AND）
    if (entityId) {
      if (normalizedDirection === 'both') {
        conditions.push('(from_id = ? OR to_id = ?)');
        params.push(entityId, entityId);
      } else if (normalizedDirection === 'incoming') {
        conditions.push('to_id = ?');
        params.push(entityId);
      } else {
        conditions.push('from_id = ?');
        params.push(entityId);
      }
    }

    // 按实体 slug 后缀过滤（规范 ID {domain}:{kind}:{slug} 与旧短 ID 均兼容）
    const suffix =
      typeof filters.entitySuffix === 'string'
        ? filters.entitySuffix.toLowerCase()
        : '';
    if (suffix) {
      const escaped = suffix.replace(/[\\%_]/g, '\\$&');
      const fromMatch =
        "(lower(from_id) = ? OR lower(from_id) LIKE ? ESCAPE '\\')";
      const toMatch = "(lower(to_id) = ? OR lower(to_id) LIKE ? ESCAPE '\\')";
      if (rawDirection === 'outgoing') {
        conditions.push(fromMatch);
        params.push(suffix, `%:${escaped}`);
      } else if (rawDirection === 'incoming') {
        conditions.push(toMatch);
        params.push(suffix, `%:${escaped}`);
      } else {
        conditions.push(`(${fromMatch} OR ${toMatch})`);
        params.push(suffix, `%:${escaped}`, suffix, `%:${escaped}`);
      }
    }

    // 按源实体过滤
    if (fromFilter) {
      conditions.push('from_id = ?');
      params.push(fromFilter);
    }

    // 按目标实体过滤
    if (toFilter) {
      conditions.push('to_id = ?');
      params.push(toFilter);
    }

    // 按关系类型过滤（与写入同口径规范化：用别名/大小写查询也能命中规范名）
    if (typeFilter) {
      conditions.push('edge_type = ?');
      params.push(normalizeRelationType(typeFilter));
    }

    // 按域过滤
    if (domainFilter) {
      conditions.push('domain = ?');
      params.push(domainFilter);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rawLimit = filters.limit;
    const limit =
      rawLimit === undefined
        ? undefined
        : Number.isFinite(Number(rawLimit))
          ? Math.min(200, Math.max(1, Math.floor(Number(rawLimit))))
          : 10;
    const limitClause = limit === undefined ? '' : `LIMIT ${limit}`;

    const sql = `SELECT * FROM ${KG_EDGES_TABLE} ${whereClause} ORDER BY created_at DESC ${limitClause}`;

    return new Promise((resolve, reject) => {
      this.db!.all(sql, params, (err, rows: KgEdgeRow[]) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(rows.map((r) => edgeRowToEdge(r)));
      });
    });
  }

  /**
   * 获取图统计信息
   */
  async getStats(): Promise<GraphStats> {
    if (!this.db) await this.init();

    const totalEdges = await new Promise<number>((resolve, reject) => {
      this.db!.get(
        `SELECT COUNT(*) AS count FROM ${KG_EDGES_TABLE} WHERE owner_key = ?`,
        [this.owner()],
        (err, row: CountRow | null) => {
          if (err) reject(err);
          else resolve(row?.count ?? 0);
        }
      );
    });

    const byTypeRows = await new Promise<EdgeTypeCountRow[]>(
      (resolve, reject) => {
        this.db!.all(
          `SELECT edge_type, COUNT(*) AS count FROM ${KG_EDGES_TABLE}
            WHERE owner_key = ? GROUP BY edge_type ORDER BY count DESC`,
          [this.owner()],
          (err: Error | null, rows: EdgeTypeCountRow[]) => {
            if (err) reject(err);
            else resolve(rows ?? []);
          }
        );
      }
    );

    const byType: Record<string, number> = {};
    for (const row of byTypeRows) {
      byType[row.edge_type] = row.count;
    }

    const entityCount = await new Promise<number>((resolve, reject) => {
      const owner = this.owner();
      this.db!.get(
        `SELECT COUNT(DISTINCT eid) AS count FROM (
          SELECT from_id AS eid FROM ${KG_EDGES_TABLE} WHERE owner_key = ?
          UNION
          SELECT to_id AS eid FROM ${KG_EDGES_TABLE} WHERE owner_key = ?
        )`,
        [owner, owner],
        (err, row: CountRow | null) => {
          if (err) reject(err);
          else resolve(row?.count ?? 0);
        }
      );
    });

    return { totalEdges, byType, totalEntities: entityCount };
  }

  /**
   * 导出所有边为 JSONL 格式
   * @returns JSONL 字符串，每行一条边
   */
  async exportJsonl(): Promise<string> {
    const edges = await this.queryEdges({});
    return edges.map((e) => JSON.stringify(e)).join('\n');
  }

  /**
   * 关闭数据库连接
   */
  async close(): Promise<void> {
    if (!this.db) return;
    return new Promise((resolve, reject) => {
      this.db!.close((err: Error | null) => {
        if (err) reject(err);
        else {
          this.db = null;
          resolve();
        }
      });
    });
  }

  // =======================================================================
  // Domain-First 工具方法
  // =======================================================================

  /**
   * 生成统一格式的实体 ID：{domain}:{kind}:{slug}
   * @example generateEntityId('botany', 'species', 'venus_flytrap')
   *   → 'botany:species:venus_flytrap'
   */
  static generateEntityId(domain: string, kind: string, slug: string): string {
    return generateEntityId(domain, kind, slug);
  }

  /**
   * 从实体 ID 解析出 domain、kind、slug
   * @example parseEntityId('botany:species:venus_flytrap')
   *   → { domain: 'botany', kind: 'species', slug: 'venus_flytrap' }
   */
  static parseEntityId(
    entityId: string
  ): { domain: string; kind: string; slug: string } | null {
    return parseEntityId(entityId);
  }

  /**
   * 清理指定域中的悬挂边（from/to 实体不在该域中的边）
   */
  async cleanupOrphans(
    validEntityIds: Set<string>,
    domain?: string
  ): Promise<number> {
    if (!this.db) await this.init();
    return cleanupOrphanEdges(
      this.db!,
      this.dbMutex,
      this.owner(),
      validEntityIds,
      domain
    );
  }
}
