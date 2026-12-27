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
 * 供应商管理器
 * 提供供应商（API Provider）的增删改查能力
 */

import { Database } from '@openliri/infra/external';
import { randomUUID } from 'crypto';
import {
  resolveDbPath,
  resolveTenantDbPath,
} from '@openliri/infra/environment';
// 租户级 DB（基础设施专项 §6.1 期 3）：库按**租户**分，用户靠 `owner_key` 行级隔离
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalFromKey,
  principalKeyOf,
  runWithPrincipal,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  getCredentialStore,
  CRED_STORED_MARKER,
  normalizeApiKey,
} from '../credentials/CredentialStore.js';

const logger = getLogger('ai:provider-manager');

/** 供应商类型 */
export type ProviderType =
  | 'openai'
  | 'deepseek'
  | 'anthropic'
  | 'google'
  | 'ollama'
  | 'llamacpp'
  | 'moonshot'
  | 'grok'
  | 'bedrock'
  | 'vertex'
  | 'azure'
  | 'custom'
  | 'openrouter'
  | 'siliconflow'
  // 媒体生成供应商（图像/视频等）
  | 'fal'
  | 'stability'
  | 'replicate'
  | 'comfy'
  // 国内视频生成供应商（异步任务模式，官方直连）
  | 'kling'
  | 'volcengine'
  | 'vidu'
  | 'minimax'
  | 'dashscope';

/** 供应商分类 */
export type ProviderCategory =
  | 'official'
  | 'aggregator'
  | 'third_party'
  | 'cn_official';

/** 供应商记录 */
export interface ProviderRecord {
  /** 唯一ID */
  id: string;
  /** 供应商名称 */
  name: string;
  /** 供应商类型 */
  providerType: ProviderType;
  /** API基础URL */
  baseUrl: string;
  /** API密钥（已加密或从环境变量引用） */
  apiKey?: string;
  /** 模型列表URL覆盖 */
  modelsUrl?: string;
  /** 自定义请求头 */
  headers?: Record<string, string>;
  /** 是否激活 */
  isActive: boolean;
  /** 排序索引 */
  sortIndex: number;
  /** 备注 */
  notes?: string;
  /** 图标 */
  icon?: string;
  /** 图标颜色 */
  iconColor?: string;
  /** 是否需要认证（API Key） */
  requiresAuth: boolean;
  /** 供应商分类（官方、聚合、第三方、国内官方） */
  category?: ProviderCategory;
  /** 创建时间 */
  createdAt: number;
  /** 更新时间 */
  updatedAt: number;
}

/** 创建供应商参数 */
export interface CreateProviderParams {
  id?: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  apiKey?: string;
  modelsUrl?: string;
  headers?: Record<string, string>;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
  requiresAuth?: boolean;
  category?: ProviderCategory;
}

/** 更新供应商参数 */
export interface UpdateProviderParams {
  name?: string;
  providerType?: ProviderType;
  baseUrl?: string;
  /**
   * API Key（P0 凭据迁移 2026-08-28）
   * - undefined → 不修改
   * - ''（空串）→ 保留现有凭据（前端编辑表单不误清）
   * - null → 显式清除凭据
   * - 非空 → 更新凭据（存入独立 CredentialStore，DB 仅存占位标记）
   */
  apiKey?: string | null;
  modelsUrl?: string;
  headers?: Record<string, string>;
  isActive?: boolean;
  sortIndex?: number;
  notes?: string;
  icon?: string;
  iconColor?: string;
  requiresAuth?: boolean;
  category?: ProviderCategory;
  /** D9 乐观并发：更新前读取到的 updated_at（秒级）。提供时做版本校验，stale write 拒绝 */
  expectedRevision?: number;
}

/** 供应商列表查询过滤器 */
export interface ProviderListFilter {
  providerType?: ProviderType;
  isActive?: boolean;
  search?: string;
}

const PROVIDERS_TABLE = 'ai_providers';

/**
 * 供应商管理器
 * 单例模式，基于 sqlite3 进行持久化存储
 */
export class ProviderManager {
  private static instance: ProviderManager;
  /** 租户级库实例缓存（键 = `tenantId`；库按租户分，用户靠 `owner_key` 行级隔离） */
  private static scopedInstances = new Map<string, ProviderManager>();
  /**
   * 显式 `dbPath` 实例缓存（键 = 路径）。仅用于测试/工具注入（如 `':memory:'`）。
   *
   * 2026-10-24 修：原实现只在**首次**创建时采纳 `dbPath`，之后无论传什么都返回同一单例
   * ⇒ `getInstance(':memory:')` 可能在默认单例已创建时拿到指向真实 `app.db` 的实例
   * （实测：CI 上跨文件残留行污染断言；更危险的是测试写入真实库）。
   */
  private static explicitInstances = new Map<string, ProviderManager>();

  private db: Database | null = null;
  private dbPath: string;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  private constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;
  }

  /**
   * 获取单例。
   *
   * 租户级 DB（基础设施专项 §6.1 期 3）：本地身份 ⇒ 原单例（零变更）；已认证身份 ⇒
   * 该**租户**的实例（`tenants/<t>/app.db`），同租户内不同用户共用连接、按 `owner_key`
   * 行级隔离。**不做"共享实例换连接"**——实例同时持有内存 provider 注册表与单字段
   * `db`，换连接会让并发请求读到别人的供应商/凭据。
   */
  static getInstance(dbPath?: string): ProviderManager {
    // ① 显式路径（测试/工具注入）：按路径分桶，**绝不**复用默认单例或租户实例。
    //    否则"首次创建后忽略入参"会让 `:memory:` 拿到指向真实 `app.db` 的实例。
    if (dbPath !== undefined) {
      const existing = ProviderManager.explicitInstances.get(dbPath);
      if (existing) return existing;
      const created = new ProviderManager(dbPath);
      ProviderManager.explicitInstances.set(dbPath, created);
      return created;
    }
    const principal = getRequestPrincipal();
    if (!isLocalPrincipal(principal)) {
      const key = principal.tenantId;
      const existing = ProviderManager.scopedInstances.get(key);
      if (existing) return existing;
      const scoped = new ProviderManager(resolveTenantDbPath(principal));
      ProviderManager.scopedInstances.set(key, scoped);
      // 多租户 P5：登记 closer（关连接 + 摘除本类缓存），删租户时统一释放文件句柄。
      // 登记键用**创建者**的 `<tenant>:<user>`（purge 按 `<tenant>:` 前缀关闭）。
      registerScopedResource(principalKeyOf(principal), () => {
        scoped.close();
        ProviderManager.scopedInstances.delete(key);
      });
      return scoped;
    }
    if (!ProviderManager.instance) {
      ProviderManager.instance = new ProviderManager(dbPath);
    }
    return ProviderManager.instance;
  }

  /**
   * 关闭库连接（幂等）。
   *
   * 多租户 P5：删租户前由 `core/identity/scopedResources` 的登记器调用，释放分区
   * `app.db` 的文件句柄（否则 Windows 上 `data/tenants/<t>/…` 删不掉）。**不**清理
   * `scopedInstances` —— 那是调用方 closer 的职责（关完必须把自己从缓存里摘掉）。
   */
  close(): void {
    try {
      this.db?.close();
    } catch {
      // 已关闭 / 关闭中：忽略（幂等）
    }
    this.db = null;
    this.initialized = false;
    this.initPromise = null;
  }

  /** 初始化数据库连接和表 */
  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this._doInitialize();
    return this.initPromise;
  }

  private async _doInitialize(): Promise<void> {
    try {
      this.db = await new Promise<Database>((resolve, reject) => {
        const db = new Database(this.dbPath, (err: Error | null) => {
          if (err) reject(err);
          else resolve(db);
        });
      });

      await this.createTables();
      // P0 凭据迁移：DB 中遗留明文 key 迁入独立 CredentialStore
      await this.migrateLegacyApiKeys();
      this.initialized = true;
      logger.info('ProviderManager 初始化完成');
    } catch (error) {
      await handleError(error, { module: 'ai:provider', action: 'initialize' });
      throw new AppError(
        'Failed to initialize ProviderManager',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PM_INIT_FAILED',
        { cause: error }
      );
    }
  }

  /** 创建数据表 */
  private async createTables(): Promise<void> {
    if (!this.db) throw new Error('Database not initialized');

    await this.runAsync(`
      CREATE TABLE IF NOT EXISTS ${PROVIDERS_TABLE} (
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT,
        models_url TEXT,
        headers TEXT DEFAULT '{}',
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_index INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        icon TEXT,
        icon_color TEXT,
        category TEXT,
        requires_auth INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
        updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
        owner_key TEXT NOT NULL DEFAULT 'local:local',
        PRIMARY KEY (id, owner_key)
      )
    `);

    // 迁移：为已存在的 DB 添加 category 列（如果不存在）
    try {
      await this.runAsync(
        `ALTER TABLE ${PROVIDERS_TABLE} ADD COLUMN category TEXT`
      );
    } catch (err) {
      // 列已存在，忽略
    }

    // 迁移：为已存在的 DB 添加 requires_auth 列（如果不存在）
    try {
      await this.runAsync(
        `ALTER TABLE ${PROVIDERS_TABLE} ADD COLUMN requires_auth INTEGER NOT NULL DEFAULT 1`
      );
    } catch (err) {
      // 列已存在，忽略
    }

    // 迁移：为已存在的 DB 添加 owner_key 列（如果不存在）。旧库（单身份）仍是
    // `id` 单列主键，`ALTER` 不能改主键，但本地全 `local:local` ⇒ 不碰撞。
    try {
      await this.runAsync(
        `ALTER TABLE ${PROVIDERS_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`
      );
    } catch (err) {
      // 列已存在，忽略
    }

    await this.runAsync(`
      CREATE INDEX IF NOT EXISTS idx_ai_providers_type
      ON ${PROVIDERS_TABLE}(provider_type)
    `);

    await this.runAsync(`
      CREATE INDEX IF NOT EXISTS idx_ai_providers_active
      ON ${PROVIDERS_TABLE}(is_active)
    `);

    logger.info('providers 表创建/验证完成');
  }

  /** 执行 SQL run，返回受影响行数（changes） */
  private runAsync(sql: string, params?: unknown[]): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      this.db!.run(
        sql,
        params || [],
        function (this: { changes: number }, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes ?? 0);
        }
      );
    });
  }

  /** 执行 SQL get */
  private getAsync<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
      this.db!.get(sql, params || [], (err: Error | null, row: unknown) => {
        if (err) reject(err);
        else resolve(row as T | undefined);
      });
    });
  }

  /** 执行 SQL all */
  private allAsync<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return new Promise<T[]>((resolve, reject) => {
      this.db!.all(sql, params || [], (err: Error | null, rows: unknown[]) => {
        if (err) reject(err);
        else resolve(rows as T[]);
      });
    });
  }

  /** 从数据库行映射到 ProviderRecord */
  private rowToProvider(row: Record<string, unknown>): ProviderRecord {
    return {
      id: row.id as string,
      name: row.name as string,
      providerType: row.provider_type as ProviderType,
      baseUrl: row.base_url as string,
      apiKey: row.api_key as string | undefined,
      modelsUrl: row.models_url as string | undefined,
      headers: (() => {
        try {
          const raw = row.headers as string;
          return raw ? JSON.parse(raw) : undefined;
        } catch (err) {
          return undefined;
        }
      })(),
      isActive: (row.is_active as number) === 1,
      sortIndex: row.sort_index as number,
      notes: row.notes as string | undefined,
      icon: row.icon as string | undefined,
      iconColor: row.icon_color as string | undefined,
      requiresAuth: (row.requires_auth as number) === 1,
      category: row.category as ProviderCategory | undefined,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  /** 初始化检查 */
  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new AppError(
        'ProviderManager not initialized. Call initialize() first.',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PM_NOT_INITIALIZED'
      );
    }
  }

  // ─── CRUD 操作 ────────────────────────────────────────

  /** 当前写入/查询的归属键（本地 ⇒ `local:local`） */
  private owner(): string {
    return getRequestPrincipalKey();
  }

  /** 获取所有供应商（支持过滤） */
  async listProviders(filter?: ProviderListFilter): Promise<ProviderRecord[]> {
    this.ensureInitialized();

    let sql = `SELECT * FROM ${PROVIDERS_TABLE} WHERE owner_key = ?`;
    const params: unknown[] = [this.owner()];

    if (filter?.providerType) {
      sql += ' AND provider_type = ?';
      params.push(filter.providerType);
    }

    if (filter?.isActive !== undefined) {
      sql += ' AND is_active = ?';
      params.push(filter.isActive ? 1 : 0);
    }

    if (filter?.search) {
      sql += ' AND (name LIKE ? OR notes LIKE ?)';
      const pattern = `%${filter.search}%`;
      params.push(pattern, pattern);
    }

    sql += ' ORDER BY sort_index ASC, name ASC';

    const rows = await this.allAsync<Record<string, unknown>>(sql, params);
    return rows.map((r) => this.rowToProvider(r));
  }

  /** 获取单个供应商 */
  async getProvider(id: string): Promise<ProviderRecord | undefined> {
    this.ensureInitialized();

    const row = await this.getAsync<Record<string, unknown>>(
      `SELECT * FROM ${PROVIDERS_TABLE} WHERE id = ? AND owner_key = ?`,
      [id, this.owner()]
    );
    return row ? this.rowToProvider(row) : undefined;
  }

  /** 创建供应商 */
  async createProvider(params: CreateProviderParams): Promise<ProviderRecord> {
    this.ensureInitialized();

    const id = randomUUID();
    const now = Math.floor(Date.now() / 1000);

    // P0 凭据迁移：密钥校验后**在 DB INSERT 成功后**再存入 CredentialStore，
    // 避免 INSERT 失败留下无记录引用的孤立凭据。
    const hasKey = !!params.apiKey;
    let apiKeyValue: string | undefined;
    if (hasKey) {
      const check = normalizeApiKey(params.apiKey!);
      if (!check.ok) {
        throw new AppError(
          check.reason === 'empty'
            ? 'API Key 为空'
            : 'API Key 包含无法写入 HTTP 请求头的字符（仅允许可打印 ASCII）',
          ErrorCategory.VALIDATION,
          ErrorSeverity.MEDIUM,
          'INVALID_API_KEY'
        );
      }
      apiKeyValue = check.value;
    }

    await this.runAsync(
      `INSERT INTO ${PROVIDERS_TABLE}
       (id, name, provider_type, base_url, api_key, models_url, headers, is_active, sort_index, requires_auth, notes, icon, icon_color, category, created_at, updated_at, owner_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.name,
        params.providerType,
        params.baseUrl,
        hasKey ? CRED_STORED_MARKER : null,
        params.modelsUrl || null,
        JSON.stringify(params.headers || {}),
        params.isActive === false ? 0 : 1,
        params.sortIndex ?? 0,
        params.requiresAuth !== false ? 1 : 0,
        params.notes || null,
        params.icon || null,
        params.iconColor || null,
        params.category || null,
        now,
        now,
        this.owner(),
      ]
    );

    if (apiKeyValue !== undefined) {
      getCredentialStore().set(id, apiKeyValue);
    }

    logger.info(`供应商已创建: ${params.name} (${id})`);
    return (await this.getProvider(id))!;
  }

  /** 更新供应商 */
  async updateProvider(
    id: string,
    params: UpdateProviderParams
  ): Promise<ProviderRecord | undefined> {
    this.ensureInitialized();

    const existing = await this.getProvider(id);
    if (!existing) {
      return undefined;
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    const now = Math.floor(Date.now() / 1000);
    let pendingCredential:
      | { kind: 'set'; value: string }
      | { kind: 'unset' }
      | null = null;

    if (params.name !== undefined) {
      fields.push('name = ?');
      values.push(params.name);
    }
    if (params.providerType !== undefined) {
      fields.push('provider_type = ?');
      values.push(params.providerType);
    }
    if (params.baseUrl !== undefined) {
      fields.push('base_url = ?');
      values.push(params.baseUrl);
    }
    if (params.apiKey !== undefined) {
      // P0 凭据迁移：undefined=不改；''=保留；null=清除；非空=校验后设置（存 CredentialStore）
      if (params.apiKey === null) {
        // 凭据变更延后到 DB 更新成功后再应用：stale write 409 不得产生副作用
        pendingCredential = { kind: 'unset' };
        fields.push('api_key = ?');
        values.push(null);
      } else if (params.apiKey !== '') {
        const check = normalizeApiKey(params.apiKey);
        if (!check.ok) {
          throw new AppError(
            check.reason === 'empty'
              ? 'API Key 为空'
              : 'API Key 包含无法写入 HTTP 请求头的字符（仅允许可打印 ASCII）',
            ErrorCategory.VALIDATION,
            ErrorSeverity.MEDIUM,
            'INVALID_API_KEY'
          );
        }
        pendingCredential = { kind: 'set', value: check.value };
        fields.push('api_key = ?');
        values.push(CRED_STORED_MARKER);
      }
      // 空串：保留现有凭据，不动 api_key 列
    }
    if (params.modelsUrl !== undefined) {
      fields.push('models_url = ?');
      values.push(params.modelsUrl || null);
    }
    if (params.headers !== undefined) {
      fields.push('headers = ?');
      values.push(JSON.stringify(params.headers));
    }
    if (params.isActive !== undefined) {
      fields.push('is_active = ?');
      values.push(params.isActive ? 1 : 0);
    }
    if (params.sortIndex !== undefined) {
      fields.push('sort_index = ?');
      values.push(params.sortIndex);
    }
    if (params.notes !== undefined) {
      fields.push('notes = ?');
      values.push(params.notes || null);
    }
    if (params.icon !== undefined) {
      fields.push('icon = ?');
      values.push(params.icon || null);
    }
    if (params.iconColor !== undefined) {
      fields.push('icon_color = ?');
      values.push(params.iconColor || null);
    }
    if (params.requiresAuth !== undefined) {
      fields.push('requires_auth = ?');
      values.push(params.requiresAuth ? 1 : 0);
    }
    if (params.category !== undefined) {
      fields.push('category = ?');
      values.push(params.category || null);
    }

    if (fields.length === 0) {
      return existing;
    }

    // 版本 token 必须每次更新严格递增：秒级 now 在同一秒内会与旧值相同，
    // 导致携带旧 expectedRevision 的第二次写入误判为最新（D9 乐观锁失效）。
    const nextUpdatedAt = Math.max(now, existing.updatedAt + 1);
    fields.push('updated_at = ?');
    values.push(nextUpdatedAt);
    values.push(id, this.owner());

    // D9 乐观并发（2026-08-28）：客户端携带 expectedRevision（更新前读取的 updated_at），
    // 写入时 WHERE 版本校验，stale write（0 行受影响）拒绝
    let whereClause = 'WHERE id = ? AND owner_key = ?';
    if (params.expectedRevision !== undefined) {
      whereClause += ' AND updated_at = ?';
      values.push(params.expectedRevision);
    }

    const changes = await this.runAsync(
      `UPDATE ${PROVIDERS_TABLE} SET ${fields.join(', ')} ${whereClause}`,
      values
    );

    if (params.expectedRevision !== undefined && changes === 0) {
      throw new AppError(
        '供应商已被其他会话修改，请刷新后重试',
        ErrorCategory.OPERATION,
        ErrorSeverity.MEDIUM,
        'PROVIDER_STALE_WRITE',
        { providerId: id }
      );
    }

    if (pendingCredential) {
      const store = getCredentialStore();
      if (pendingCredential.kind === 'set') {
        store.set(id, pendingCredential.value);
      } else {
        store.unset(id);
      }
    }

    logger.info(`供应商已更新: ${id}`);
    return this.getProvider(id);
  }

  /** 删除供应商 */
  async deleteProvider(id: string): Promise<boolean> {
    this.ensureInitialized();

    const existing = await this.getProvider(id);
    if (!existing) {
      return false;
    }

    // N-59（2026-09-20）：级联停用**强绑定**该供应商的模型（model_registry.provider_id = 本 UUID）。
    // 原实现只删供应商行 ⇒ 模型记录残留且 enabled=1，切换引用它们的会话时
    // ModelRuntimeAPI 报 400「供应商未找到或未启用」。仅处理 UUID 强绑定；
    // provider_id 存 provider_type 的松绑定由 ProviderRegistry.getByType 解析，不在此处理。
    const { modelPricingService } =
      await import('../models/ModelPricingService.js');
    await modelPricingService.initialize();
    const boundModels = await modelPricingService.getModelsByProviderId(id);

    await this.runAsync(
      `DELETE FROM ${PROVIDERS_TABLE} WHERE id = ? AND owner_key = ?`,
      [id, this.owner()]
    );

    // DB 删除成功后再清理独立凭据，避免凭据文件残留已删除供应商的 API Key
    getCredentialStore().unset(id);

    const disabledModelIds: string[] = [];
    for (const m of boundModels) {
      if (!m.enabled) continue; // 幂等：已停用不重复写
      await modelPricingService.setModelEnabledById(m.id, false);
      disabledModelIds.push(m.modelId);
    }

    // N-59 后续（2026-10-22）：**同时清理任务分工 / 当前模型对它们的引用** ——
    // 只停用模型仍会让 `ai_app_model_configs`（`chat`/`current`/`phase_*` …）指着
    // "孤儿模型"，切到这些任务时报「供应商未找到或未启用」。清理实现与"删除模型"
    // 路径共用 `ModelRouter.cleanupTaskRef`（单一实现）。
    const purgedRefs: string[] = [];
    try {
      const { modelRouter } = await import('../modelRouter.js');
      for (const m of boundModels) {
        const purged = await modelRouter.cleanupTaskRef(m.id);
        for (const appType of purged)
          purgedRefs.push(`${appType}←${m.modelId}`);
      }
    } catch (err) {
      // 清理失败不阻断供应商删除（配置悬空是既有数据的次要问题，可下次启动收敛）
      logger.warning('供应商删除后清理任务分工引用失败（下次启动会收敛）', {
        providerId: id,
        error: String(err),
      });
    }

    logger.info(
      disabledModelIds.length > 0
        ? `供应商已删除: ${existing.name} (${id})；同时停用 ${disabledModelIds.length} 个强绑定模型: [${disabledModelIds.join(', ')}]${
            purgedRefs.length > 0
              ? `；并清理 ${purgedRefs.length} 条任务分工/当前模型配置: [${purgedRefs.join(', ')}]`
              : ''
          }`
        : `供应商已删除: ${existing.name} (${id})`
    );
    return true;
  }

  /** 激活/停用供应商 */
  async toggleProvider(
    id: string,
    active: boolean
  ): Promise<ProviderRecord | undefined> {
    return this.updateProvider(id, { isActive: active });
  }

  /** 设置供应商排序 */
  async setSortOrder(
    id: string,
    sortIndex: number
  ): Promise<ProviderRecord | undefined> {
    return this.updateProvider(id, { sortIndex });
  }

  /** 获取按类型分组的供应商统计 */
  async getProviderStats(): Promise<
    { type: string; count: number; active: number }[]
  > {
    this.ensureInitialized();

    const rows = await this.allAsync<{
      provider_type: string;
      count: number;
      active: number;
    }>(
      `SELECT provider_type, COUNT(*) as count,
         SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) as active
       FROM ${PROVIDERS_TABLE}
       WHERE owner_key = ?
       GROUP BY provider_type
       ORDER BY count DESC`,
      [this.owner()]
    );

    return rows.map((r) => ({
      type: r.provider_type,
      count: r.count,
      active: r.active,
    }));
  }

  // ─── P0 凭据迁移（2026-08-28）───────────────────────

  /** 是否为"已存凭据"占位（真实密钥在 CredentialStore） */
  isStoredMarker(apiKey: string | undefined): boolean {
    return apiKey === CRED_STORED_MARKER;
  }

  /** Provider 是否已配置 API Key */
  async hasStoredApiKey(id: string): Promise<boolean> {
    this.ensureInitialized();
    const record = await this.getProvider(id);
    if (!record) return false;
    if (this.isStoredMarker(record.apiKey)) {
      return getCredentialStore().has(id);
    }
    return !!record.apiKey;
  }

  /**
   * 迁移遗留明文 API Key：DB 中 api_key 非空且非占位的记录
   * → 写入 CredentialStore → DB 改写占位标记。幂等。
   *
   * ⚠️ 租户库（§6.1）：这是 init 期的**跨用户维护动作**（不按 owner 过滤）—— 但每行必须
   * 在**该行归属者**的身份下写入 CredentialStore，否则会把别人的明文密钥写进当前用户的
   * 凭据文件。新写入一律只存占位标记 ⇒ 命中本迁移的只可能是历史遗留行。
   */
  private async migrateLegacyApiKeys(): Promise<void> {
    try {
      const rows = await this.allAsync<{
        id: string;
        api_key: string;
        owner_key: string;
      }>(
        `SELECT id, api_key, owner_key FROM ${PROVIDERS_TABLE}
         WHERE api_key IS NOT NULL AND api_key != '' AND api_key != ?`,
        [CRED_STORED_MARKER]
      );
      if (rows.length === 0) return;

      let migrated = 0;
      for (const row of rows) {
        const key = row.api_key;
        if (!key) continue;
        const migrateOne = async (): Promise<void> => {
          getCredentialStore().set(row.id, key);
          await this.runAsync(
            `UPDATE ${PROVIDERS_TABLE} SET api_key = ?, updated_at = ?
              WHERE id = ? AND owner_key = ?`,
            [
              CRED_STORED_MARKER,
              Math.floor(Date.now() / 1000),
              row.id,
              row.owner_key,
            ]
          );
        };
        const principal = row.owner_key
          ? principalFromKey(row.owner_key)
          : null;
        if (principal) await runWithPrincipal(principal, migrateOne);
        else await migrateOne();
        migrated++;
      }
      logger.info(`已迁移 ${migrated} 条遗留明文 API Key 到 CredentialStore`);
    } catch (err) {
      void handleError(err, {
        module: 'ai:provider',
        action: 'migrateLegacyApiKeys',
      });
    }
  }
}

/**
 * 取 ProviderManager（多租户 P1 的唯一入口）。
 *
 * 本地身份（桌面 / CLI / 后台 / 无请求作用域）⇒ 原单例；已认证身份 ⇒ 该身份自己的实例。
 * 之所以用**访问器**而非常量：常量会在模块求值时冻结成"本地实例"，请求级身份永远取不到
 * 自己的供应商与凭据。
 */
export function getProviderManager(): ProviderManager {
  return ProviderManager.getInstance();
}
