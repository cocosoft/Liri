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
 * 模型注册表服务（单一数据源）
 *
 * 统一管理模型定义 + 定价 + 启停状态，数据存储于 model_registry 表。
 * 启动时从 models.default.yaml 种子到 DB（首次/表空时），此后所有读写均以 DB 为准。
 *
 * 旧 model_pricing 表在首次初始化时自动迁移并废弃。
 *
 * 使用方式:
 *   import { modelPricingService } from './ModelPricingService.js';
 *   await modelPricingService.initialize();
 *   const pricing = await modelPricingService.getPricing('gpt-4o');
 */

import { Database } from '@openliri/infra/external';
import { randomUUID } from 'crypto';
import {
  resolveDbPath,
  resolveTenantDbPath,
} from '@openliri/infra/environment';
// 租户级 DB（基础设施专项 §6.1 / §8-#14）：库按**租户**分，用户靠 `owner_key` 行级隔离
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
// 2026-09-30 下沉 core（A1 分层倒挂收口）：`BillingMode` 被 `ModelPricing`（详见
// `core/pricing.ts`）引用，定义若留在 app 层会让 core 侧新造 core → app 倒挂 ⇒ 定义移至 core，
// 本文件原样转出（`@modules/ai` 对外导出名不变）。
import type { BillingMode, TimeBasedPrice } from '@openliri/kernel/pricing.js';

/** sqlite3 db.run() 回调中的 this 上下文 */
interface SqliteRunContext {
  changes: number;
  lastID: number;
}
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('ai:pricing');

const REGISTRY_TABLE = 'model_registry';
const OLD_PRICING_TABLE = 'model_pricing';

/** 数据库行原始列名 → 接口字段名映射 */
const COLUMN_MAP: Record<string, string> = {
  model_id: 'modelId',
  display_name: 'displayName',
  context_window: 'contextWindow',
  max_output_tokens: 'maxOutputTokens',
  max_pixels: 'maxPixels',
  input_price: 'inputCostPerMillion',
  output_price: 'outputCostPerMillion',
  cache_read_price: 'cacheReadCostPerMillion',
  cache_write_price: 'cacheWriteCostPerMillion',
  cost_multiplier: 'costMultiplier',
  pricing_source: 'pricingSource',
  is_custom: 'isCustom',
  provider_id: 'providerId',
  provider_mappings: 'providerMappings',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
};

/** 模型注册表记录（完整字段） */
// 计费模式：按 token / 按次 / 混合 —— 2026-09-30 下沉 core（见文件头 import 说明），此处转出
export type { BillingMode };

// 2026-10-01 下沉 core（`R00-001` 倒挂收口 D-155）：定义移至 `core/pricing.ts`，此处**原样转出**
// ⇒ `@modules/ai` 的 `TimeBasedPrice` 导出名与结构逐字不变。
export type { TimeBasedPrice };

export interface ModelPricingRecord {
  id: string;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  /**
   * 生图单张最大像素数（宽 × 高）。
   * `0` = 未配置（不做本地预检，交由供应商校验）。
   * 2026-12-06：真机请求 1088×1920（2,088,960 像素）被供应商 400 拒绝 ⇒ 需要模型级上限。
   */
  maxPixels: number;
  capabilities: string[];
  /** JSON: {"firstParty":"gpt-4o","openai":"gpt-4o"} */
  providerMappings: Record<string, string>;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion: number;
  cacheWriteCostPerMillion: number;
  costMultiplier: number;
  pricingSource: string;
  isCustom: boolean;
  providerId: string;
  enabled: boolean;
  /** 计费模式（默认 'token'） */
  billingMode: BillingMode;
  /** 按次计价单价（美元/请求，仅 billingMode 含 per_request 时生效） */
  pricePerRequest: number;
  /** 分时价格（JSON 数组，默认 []） */
  timeBasedPricing: TimeBasedPrice[];
  createdAt: number;
  updatedAt: number;
}

/** 创建/更新模型参数 */
export interface UpsertPricingParams {
  modelId: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** 生图单张最大像素数；`0`/缺省 = 未配置 */
  maxPixels?: number;
  capabilities?: string[];
  providerMappings?: Record<string, string>;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  costMultiplier?: number;
  pricingSource?: string;
  providerId?: string;
  enabled?: boolean;
  /** 是否为用户自定义模型（is_custom=1，官方价格同步不覆盖） */
  isCustom?: boolean;
  billingMode?: BillingMode;
  pricePerRequest?: number;
  timeBasedPricing?: TimeBasedPrice[];
}

/** 将数据库行转为 ModelPricingRecord */
function rowToRecord(row: Record<string, unknown>): ModelPricingRecord {
  let capabilities: string[] = [];
  try {
    const raw = row.capabilities as string;
    if (raw) capabilities = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  let providerMappings: Record<string, string> = {};
  try {
    const raw = row.provider_mappings as string;
    if (raw) providerMappings = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  let timeBasedPricing: TimeBasedPrice[] = [];
  try {
    const raw = row.time_based_pricing as string;
    if (raw) timeBasedPricing = JSON.parse(raw);
  } catch (err) {
    /* 静默忽略 */
  }

  const rawPricingSource = (row.pricing_source as string) || 'default';

  return {
    id: row.id as string,
    modelId: row.model_id as string,
    displayName: row.display_name as string,
    contextWindow: (row.context_window as number) || 200000,
    maxOutputTokens: (row.max_output_tokens as number) || 8192,
    maxPixels: (row.max_pixels as number) || 0,
    capabilities,
    providerMappings,
    inputCostPerMillion: (row.input_price as number) || 0,
    outputCostPerMillion: (row.output_price as number) || 0,
    cacheReadCostPerMillion: (row.cache_read_price as number) || 0,
    cacheWriteCostPerMillion: (row.cache_write_price as number) || 0,
    costMultiplier: (row.cost_multiplier as number) ?? 1.0,
    // 历史定价面板写入的非法值 'custom' 归一为规范值 'manual'
    pricingSource: rawPricingSource === 'custom' ? 'manual' : rawPricingSource,
    isCustom: (row.is_custom as number) === 1,
    providerId: (row.provider_id as string) || '',
    enabled: (row.enabled as number) !== 0,
    billingMode: (row.billing_mode as BillingMode) || 'token',
    pricePerRequest: (row.price_per_request as number) || 0,
    timeBasedPricing,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

/**
 * 模型注册表服务（单一数据源）
 *
 * 所有模型数据（定义、定价、启停）统一由 model_registry 表管理。
 * YAML 仅在首次启动时作为种子数据写入，之后所有读写以 DB 为准。
 */
export class ModelPricingService {
  private static instance: ModelPricingService;
  /** 租户级库实例缓存（键 = `tenantId`；库按租户分，用户靠 `owner_key` 行级隔离） */
  private static scopedInstances = new Map<string, ModelPricingService>();

  private db: Database | null = null;
  private dbPath: string;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private seeded = false;
  /** 已播过 YAML 种子的归属者（租户内实例共享；按 owner 各播一次） */
  private seededOwners = new Set<string>();

  private constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;
  }

  /** 显式 `dbPath` 实例缓存（键 = 路径；仅测试/工具注入，如 `':memory:'`） */
  private static explicitInstances = new Map<string, ModelPricingService>();

  /**
   * 取实例。
   *
   * 租户级 DB（§6.1 / §8-#14）：本地身份 ⇒ 原单例（零变更）；已认证身份 ⇒ 该**租户**的
   * 实例（`tenants/<t>/app.db`），同租户内不同用户共用连接、按 `owner_key` 行级隔离。
   */
  static getInstance(dbPath?: string): ModelPricingService {
    // 2026-10-24：显式路径（测试/工具注入）按路径分桶，**不**复用默认单例 ——
    // 原"首次创建后忽略入参"会让 `:memory:` 在默认单例已存在时拿到真实 `app.db`。
    if (dbPath !== undefined) {
      const existing = ModelPricingService.explicitInstances.get(dbPath);
      if (existing) return existing;
      const created = new ModelPricingService(dbPath);
      ModelPricingService.explicitInstances.set(dbPath, created);
      return created;
    }
    const principal = getRequestPrincipal();
    if (!isLocalPrincipal(principal)) {
      const key = principal.tenantId;
      const existing = ModelPricingService.scopedInstances.get(key);
      if (existing) return existing;
      const scoped = new ModelPricingService(resolveTenantDbPath(principal));
      ModelPricingService.scopedInstances.set(key, scoped);
      // 登记键用**创建者**的 `<tenant>:<user>`（purge 按 `<tenant>:` 前缀关闭）
      registerScopedResource(principalKeyOf(principal), () => {
        scoped.close();
        ModelPricingService.scopedInstances.delete(key);
      });
      return scoped;
    }
    if (!ModelPricingService.instance) {
      ModelPricingService.instance = new ModelPricingService(dbPath);
    }
    return ModelPricingService.instance;
  }

  /** 当前写入/查询的归属键（本地 ⇒ `local:local`） */
  private owner(): string {
    return getRequestPrincipalKey();
  }

  /** 关闭连接（幂等；仅 scoped 实例与测试使用） */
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

  /** 仅测试：关掉并清空租户级实例缓存（**生产不调用**） */
  static resetScopedForTest(): void {
    for (const svc of ModelPricingService.scopedInstances.values()) {
      svc.close();
    }
    ModelPricingService.scopedInstances.clear();
  }

  async initialize(): Promise<void> {
    if (!this.initialized) {
      this.initPromise ??= this._doInitialize();
      await this.initPromise;
    }
    // 租户内**每个用户**首次使用时各播一次 YAML 种子（实例/连接是租户级共享）
    await this.ensureSeededForCurrentOwner();
  }

  /** 为当前归属者补种子（幂等：同一 owner 每进程一次；`INSERT OR IGNORE` 兜底） */
  private async ensureSeededForCurrentOwner(): Promise<void> {
    const owner = this.owner();
    if (this.seededOwners.has(owner)) return;
    await this.seedFromYamlIfEmpty();
    this.seededOwners.add(owner);
  }

  /** 是否已经从 YAML 种过数据 */
  isSeeded(): boolean {
    return this.seeded;
  }

  private async _doInitialize(): Promise<void> {
    try {
      this.db = await new Promise<Database>((resolve, reject) => {
        const db = new Database(this.dbPath, (err: Error | null) => {
          if (err) reject(err);
          else resolve(db);
        });
      });

      await this.createRegistryTable();
      await this.migrateOldPricingTable();
      await this.migrateBackfillUUIDs();

      this.initialized = true;
      logger.info(
        'ModelPricingService 初始化完成（model_registry 单一数据源）'
      );
    } catch (error) {
      await handleError(error, { module: 'ai:pricing', action: 'initialize' });
      throw new AppError(
        'Failed to initialize ModelPricingService',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PRICING_INIT_FAILED',
        { cause: error }
      );
    }
  }

  private async createRegistryTable(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `CREATE TABLE IF NOT EXISTS ${REGISTRY_TABLE} (
          id                 TEXT NOT NULL DEFAULT '',
          model_id           TEXT NOT NULL,
          display_name       TEXT NOT NULL DEFAULT '',
          context_window     INTEGER NOT NULL DEFAULT 200000,
          max_output_tokens  INTEGER NOT NULL DEFAULT 8192,
          max_pixels         INTEGER NOT NULL DEFAULT 0,
          capabilities       TEXT NOT NULL DEFAULT '[]',
          provider_mappings  TEXT NOT NULL DEFAULT '{}',
          input_price        REAL NOT NULL DEFAULT 0,
          output_price       REAL NOT NULL DEFAULT 0,
          cache_read_price   REAL NOT NULL DEFAULT 0,
          cache_write_price  REAL NOT NULL DEFAULT 0,
          cost_multiplier    REAL NOT NULL DEFAULT 1.0,
          pricing_source     TEXT NOT NULL DEFAULT 'default',
          provider_id        TEXT NOT NULL DEFAULT '',
          billing_mode       TEXT NOT NULL DEFAULT 'token',
          price_per_request  REAL NOT NULL DEFAULT 0,
          time_based_pricing TEXT NOT NULL DEFAULT '[]',
          enabled            INTEGER NOT NULL DEFAULT 1,
          is_custom          INTEGER NOT NULL DEFAULT 0,
          created_at         INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          updated_at         INTEGER NOT NULL DEFAULT (strftime('%s','now')),
          owner_key          TEXT NOT NULL DEFAULT 'local:local',
          PRIMARY KEY (model_id, owner_key)
        )`,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // 兼容旧列：生图最大像素（0 = 未配置）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN max_pixels INTEGER NOT NULL DEFAULT 0`,
        () => resolve()
      );
    });

    // 兼容旧列：尝试添加可能缺失的 is_custom 列（已存在的库）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN is_custom INTEGER NOT NULL DEFAULT 0`,
        () => resolve()
      );
    });

    // 兼容旧列：尝试添加可能缺失的 id 列（已存在的库）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN id TEXT NOT NULL DEFAULT ''`,
        () => resolve()
      );
    });

    // 兼容旧列：尝试添加可能缺失的 cost_multiplier 列（已存在的库）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN cost_multiplier REAL NOT NULL DEFAULT 1.0`,
        () => resolve()
      );
    });

    // 兼容旧列：尝试添加可能缺失的 pricing_source 列（已存在的库）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN pricing_source TEXT NOT NULL DEFAULT 'default'`,
        () => resolve()
      );
    });

    // 兼容旧列：计费模式（token / per_request / token_and_per_request）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'token'`,
        () => resolve()
      );
    });

    // 兼容旧列：按次计价单价（美元/请求）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN price_per_request REAL NOT NULL DEFAULT 0`,
        () => resolve()
      );
    });

    // 兼容旧列：分时价格（JSON 数组）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN time_based_pricing TEXT NOT NULL DEFAULT '[]'`,
        () => resolve()
      );
    });

    // 兼容旧库：归属列（租户库 §6.1 / §8-#14）。旧库（单身份）补列默认 `local:local`
    // ⇒ 行为不变；`ALTER` 不能改主键（旧库仍是 `model_id` 单列），本地单身份不碰撞。
    await new Promise<void>((resolve) => {
      this.db!.run(
        `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
        () => resolve()
      );
    });

    // UUID 唯一索引（仅非空值）
    await new Promise<void>((resolve) => {
      this.db!.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_model_registry_id ON ${REGISTRY_TABLE}(id) WHERE id IS NOT NULL AND id != ''`,
        () => resolve()
      );
    });

    // 旧库主键仍是单列 `model_id`（SQLite ALTER 改不了主键）⇒ 补建与
    // `ON CONFLICT(model_id, owner_key)` 匹配的唯一索引（同 SessionRouterStore 修法），
    // 否则旧库 reSeedFromYaml 会报 ON CONFLICT 约束不匹配。新库复合主键已满足。
    const tableColumns = await new Promise<Array<{ name: string; pk: number }>>(
      (resolve, reject) => {
        this.db!.all(
          `PRAGMA table_info(${REGISTRY_TABLE})`,
          (err: Error | null, rows: unknown) => {
            if (err) reject(err);
            else resolve((rows ?? []) as Array<{ name: string; pk: number }>);
          }
        );
      }
    );
    const pkColumns = new Set(
      tableColumns.filter((c) => c.pk > 0).map((c) => c.name)
    );
    if (!pkColumns.has('owner_key')) {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `CREATE UNIQUE INDEX IF NOT EXISTS ux_${REGISTRY_TABLE}_owner
             ON ${REGISTRY_TABLE}(model_id, owner_key)`,
          (err: Error | null) => (err ? reject(err) : resolve())
        );
      });
    }

    logger.info('model_registry 表创建/验证完成');
  }

  /** Promise 化 db.run */
  private runAsync(sql: string, params: unknown[] = []): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.db!.run(sql, params, (err: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /** 为存量记录回填 UUID（事务包裹，避免逐条 COMMIT） */
  private async migrateBackfillUUIDs(): Promise<void> {
    // 维护动作：跨用户回填（`owner_key` 一并取出，UPDATE 用它精确定位
    // —— 同租户两用户可能有同名 `model_id`，只按 model_id 更新会撞 UUID 唯一索引）
    const rows = await new Promise<{ model_id: string; owner_key: string }[]>(
      (resolve, reject) => {
        this.db!.all(
          `SELECT model_id, owner_key FROM ${REGISTRY_TABLE}
            WHERE id = '' OR id IS NULL`,
          (err: Error | null, rows: unknown[]) => {
            if (err) reject(err);
            else resolve(rows as { model_id: string; owner_key: string }[]);
          }
        );
      }
    );

    if (rows.length === 0) return;

    logger.info(`开始为 ${rows.length} 条模型记录回填 UUID`);
    await this.runAsync('BEGIN TRANSACTION');
    try {
      for (const row of rows) {
        await this.runAsync(
          `UPDATE ${REGISTRY_TABLE} SET id = ? WHERE model_id = ? AND owner_key = ?`,
          [randomUUID(), row.model_id, row.owner_key]
        );
      }
      await this.runAsync('COMMIT');
      logger.info(`已完成 ${rows.length} 条模型记录 UUID 回填`);
    } catch (err) {
      // @ignore-catch — ROLLBACK失败不影响已抛出的原始异常
      await this.runAsync('ROLLBACK').catch(() => {});
      throw err;
    }
  }

  /** 迁移旧 model_pricing 表数据到 model_registry，然后删除旧表 */
  private async migrateOldPricingTable(): Promise<void> {
    // 检查旧表是否存在
    const tableExists = await new Promise<boolean>((resolve, reject) => {
      this.db!.get(
        `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
        [OLD_PRICING_TABLE],
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else resolve(!!row);
        }
      );
    });

    if (!tableExists) return;

    // 检查 model_registry 是否已有数据（避免重复迁移）
    const registryCount = await new Promise<number>((resolve, reject) => {
      this.db!.get(
        `SELECT COUNT(*) as cnt FROM ${REGISTRY_TABLE}`,
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else resolve((row as Record<string, number>).cnt);
        }
      );
    });

    if (registryCount > 0) {
      // 已有数据，直接删旧表
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DROP TABLE IF EXISTS ${OLD_PRICING_TABLE}`,
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      logger.info('旧 model_pricing 表已废弃并删除（新表已有数据）');
      return;
    }

    // 迁移数据
    const oldRows = await new Promise<Record<string, unknown>[]>(
      (resolve, reject) => {
        this.db!.all(
          `SELECT * FROM ${OLD_PRICING_TABLE}`,
          (err: Error | null, rows: unknown[]) => {
            if (err) reject(err);
            else resolve(rows as Record<string, unknown>[]);
          }
        );
      }
    );

    if (oldRows.length === 0) {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `DROP TABLE IF EXISTS ${OLD_PRICING_TABLE}`,
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      logger.info('旧 model_pricing 表为空，已直接删除');
      return;
    }

    let migrated = 0;
    for (const old of oldRows) {
      try {
        const id = randomUUID();
        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            `INSERT OR IGNORE INTO ${REGISTRY_TABLE}
             (id, model_id, display_name, input_price, output_price,
              cache_read_price, cache_write_price, provider_id,
              enabled, is_custom, created_at, updated_at, owner_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              old.model_id,
              old.display_name || '',
              (old.input_price as number) ||
                (old.input_cost_per_million as number) ||
                0,
              (old.output_price as number) ||
                (old.output_cost_per_million as number) ||
                0,
              (old.cache_read_price as number) ||
                (old.cache_read_cost_per_million as number) ||
                0,
              (old.cache_write_price as number) ||
                (old.cache_write_cost_per_million as number) ||
                0,
              (old.provider_id as string) || (old.provider as string) || '',
              old.enabled ?? 1,
              old.is_custom ?? 0,
              old.created_at || Math.floor(Date.now() / 1000),
              old.updated_at || Math.floor(Date.now() / 1000),
              this.owner(),
            ],
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
        migrated++;
      } catch (err) {
        // 单行迁移失败继续下一行
      }
    }

    // 删除旧表
    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `DROP TABLE IF EXISTS ${OLD_PRICING_TABLE}`,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    logger.info(
      `旧 model_pricing 表已迁移：${migrated}/${oldRows.length} 条记录 → model_registry，旧表已删除`
    );
  }

  /** 首次启动时从 YAML 种子数据到 DB（种子按**归属者**各自播种） */
  private async seedFromYamlIfEmpty(): Promise<void> {
    const count = await new Promise<number>((resolve, reject) => {
      this.db!.get(
        `SELECT COUNT(*) as cnt FROM ${REGISTRY_TABLE} WHERE owner_key = ?`,
        [this.owner()],
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else resolve((row as Record<string, number>).cnt);
        }
      );
    });

    if (count > 0) {
      this.seeded = true;
      return; // 已有数据，不需要种子
    }

    try {
      const { loadDefaultModels } = await import('../config/defaultModels.js');
      const data = loadDefaultModels();
      const modelIds = Object.keys(data.models);

      if (modelIds.length === 0) {
        logger.warning('YAML 种子数据为空，跳过 seeding');
        return;
      }

      let seeded = 0;
      const now = Math.floor(Date.now() / 1000);

      for (const [key, entry] of Object.entries(data.models)) {
        const providerMappings = entry.providers || {};
        const capabilities = entry.capabilities || [];
        const id = randomUUID();

        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            `INSERT OR IGNORE INTO ${REGISTRY_TABLE}
             (id, model_id, display_name, context_window, max_output_tokens,
              capabilities, provider_mappings,
              input_price, output_price, cache_read_price, cache_write_price,
              provider_id, enabled, is_custom, created_at, updated_at, owner_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
            [
              id,
              key,
              entry.displayName || key,
              entry.contextWindow || 200000,
              entry.maxOutputTokens || 8192,
              JSON.stringify(capabilities),
              JSON.stringify(providerMappings),
              entry.pricing?.inputPer1M || 0,
              entry.pricing?.outputPer1M || 0,
              entry.pricing?.cacheReadPer1M || 0,
              entry.pricing?.cacheWritePer1M || 0,
              // 推断主 provider：取 provider_mappings 中除了 firstParty 外的第一个 key
              Object.keys(providerMappings).find((k) => k !== 'firstParty') ||
                '',
              now,
              now,
              this.owner(),
            ],
            (err: Error | null) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
        seeded++;
      }

      this.seeded = true;
      logger.info(`已从 YAML 种子 ${seeded} 个模型到 model_registry 表`);
    } catch (err) {
      void handleError(err, {
        module: 'ai:pricing',
        action: 'seedFromYaml',
      });
    }
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.db) {
      throw new AppError(
        'ModelPricingService not initialized',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'PRICING_NOT_INIT'
      );
    }
  }

  /** 获取或更新模型 */
  async upsertPricing(
    params: UpsertPricingParams
  ): Promise<ModelPricingRecord> {
    this.ensureInitialized();

    const now = Math.floor(Date.now() / 1000);
    const existing = await this.getPricing(params.modelId);

    // 价格更新日志（入口）：记录 modelId/操作类型预判/传入关键字段/是否已有记录，
    // 便于排查 BUG 3 修复（input_price/output_price 兜底）是否真的生效，
    // 以及定位是哪个调用方触发了 upsert。
    logger.info('upsertPricing:入口', {
      modelId: params.modelId,
      operation: existing ? 'UPDATE' : 'INSERT',
      hasExisting: !!existing,
      // 传入的字段（用于排查调用方是否遗漏关键字段）
      inputCostPerMillion: params.inputCostPerMillion,
      outputCostPerMillion: params.outputCostPerMillion,
      contextWindow: params.contextWindow,
      pricingSource: params.pricingSource,
      providerId: params.providerId,
      // existing 的关键字段（UPDATE 分支兜底值来源）
      existingInputCost: existing?.inputCostPerMillion,
      existingOutputCost: existing?.outputCostPerMillion,
      existingContextWindow: existing?.contextWindow,
    });

    if (existing) {
      const providerMappings = params.providerMappings
        ? JSON.stringify(params.providerMappings)
        : existing.providerMappings
          ? JSON.stringify(existing.providerMappings)
          : '{}';
      const capabilities = params.capabilities
        ? JSON.stringify(params.capabilities)
        : existing.capabilities
          ? JSON.stringify(existing.capabilities)
          : '[]';

      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `UPDATE ${REGISTRY_TABLE} SET
           display_name = ?, context_window = ?, max_output_tokens = ?,
           max_pixels = ?,
           capabilities = ?, provider_mappings = ?,
           input_price = ?, output_price = ?,
           cache_read_price = ?, cache_write_price = ?,
           cost_multiplier = ?, pricing_source = ?,
           provider_id = ?, billing_mode = ?, price_per_request = ?,
           time_based_pricing = ?, enabled = ?, is_custom = ?, updated_at = ?
           WHERE model_id = ? AND owner_key = ?`,
          [
            params.displayName || existing.displayName,
            params.contextWindow ?? existing.contextWindow,
            params.maxOutputTokens ?? existing.maxOutputTokens,
            params.maxPixels ?? existing.maxPixels ?? 0,
            capabilities,
            providerMappings,
            params.inputCostPerMillion ?? existing.inputCostPerMillion ?? 0,
            params.outputCostPerMillion ?? existing.outputCostPerMillion ?? 0,
            params.cacheReadCostPerMillion ?? existing.cacheReadCostPerMillion,
            params.cacheWriteCostPerMillion ??
              existing.cacheWriteCostPerMillion,
            params.costMultiplier ?? existing.costMultiplier ?? 1.0,
            params.pricingSource || existing.pricingSource || 'default',
            params.providerId || existing.providerId || '',
            params.billingMode || existing.billingMode || 'token',
            params.pricePerRequest ?? existing.pricePerRequest ?? 0,
            params.timeBasedPricing
              ? JSON.stringify(params.timeBasedPricing)
              : existing.timeBasedPricing
                ? JSON.stringify(existing.timeBasedPricing)
                : '[]',
            params.enabled !== undefined
              ? params.enabled
                ? 1
                : 0
              : existing.enabled
                ? 1
                : 0,
            params.isCustom !== undefined
              ? params.isCustom
                ? 1
                : 0
              : existing.isCustom
                ? 1
                : 0,
            now,
            params.modelId,
            this.owner(),
          ],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });

      // 价格更新日志（UPDATE 分支完成）：记录实际写入的价格值，
      // 验证 BUG 3 修复（input_price/output_price 兜底）是否生效。
      // 当 params.inputCostPerMillion 为 undefined 时，应回退到 existing 再到 0。
      const finalInputCost =
        params.inputCostPerMillion ?? existing.inputCostPerMillion ?? 0;
      const finalOutputCost =
        params.outputCostPerMillion ?? existing.outputCostPerMillion ?? 0;
      const finalContextWindow = params.contextWindow ?? existing.contextWindow;
      logger.info('upsertPricing:UPDATE 完成', {
        modelId: params.modelId,
        // 兜底链路：params → existing → 0（验证 BUG 3 修复）
        inputCostPerMillion: {
          fromParams: params.inputCostPerMillion,
          fromExisting: existing.inputCostPerMillion,
          final: finalInputCost,
          usedFallback:
            params.inputCostPerMillion === undefined &&
            existing.inputCostPerMillion !== undefined,
        },
        outputCostPerMillion: {
          fromParams: params.outputCostPerMillion,
          fromExisting: existing.outputCostPerMillion,
          final: finalOutputCost,
          usedFallback:
            params.outputCostPerMillion === undefined &&
            existing.outputCostPerMillion !== undefined,
        },
        contextWindow: {
          fromParams: params.contextWindow,
          fromExisting: existing.contextWindow,
          final: finalContextWindow,
        },
        pricingSource:
          params.pricingSource || existing.pricingSource || 'default',
        providerId: params.providerId || existing.providerId || '',
      });
    } else {
      const id = randomUUID();
      const providerMappings = params.providerMappings
        ? JSON.stringify(params.providerMappings)
        : '{}';
      const capabilities = params.capabilities
        ? JSON.stringify(params.capabilities)
        : '[]';

      await new Promise<void>((resolve, reject) => {
        this.db!.run(
          `INSERT INTO ${REGISTRY_TABLE}
           (id, model_id, display_name, context_window, max_output_tokens,
            max_pixels, capabilities, provider_mappings,
            input_price, output_price, cache_read_price, cache_write_price,
            cost_multiplier, pricing_source,
            provider_id, billing_mode, price_per_request, time_based_pricing,
            enabled, is_custom, created_at, updated_at, owner_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            params.modelId,
            params.displayName || params.modelId,
            params.contextWindow ?? 200000,
            params.maxOutputTokens ?? 8192,
            params.maxPixels ?? 0,
            capabilities,
            providerMappings,
            params.inputCostPerMillion,
            params.outputCostPerMillion,
            params.cacheReadCostPerMillion || 0,
            params.cacheWriteCostPerMillion || 0,
            params.costMultiplier ?? 1.0,
            params.pricingSource || 'default',
            params.providerId || '',
            params.billingMode || 'token',
            params.pricePerRequest || 0,
            params.timeBasedPricing
              ? JSON.stringify(params.timeBasedPricing)
              : '[]',
            params.enabled === undefined ? 1 : params.enabled ? 1 : 0,
            params.isCustom ? 1 : 0,
            now,
            now,
            this.owner(),
          ],
          (err: Error | null) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });

      // 价格更新日志（INSERT 分支完成）：记录新增记录的关键字段，
      // INSERT 无兜底链路（params 直接写入），关注调用方是否传了价格。
      logger.info('upsertPricing:INSERT 完成', {
        modelId: params.modelId,
        newId: id,
        // INSERT 分支直接写 params 值，无 existing 兜底
        inputCostPerMillion: params.inputCostPerMillion,
        outputCostPerMillion: params.outputCostPerMillion,
        contextWindow: params.contextWindow ?? 200000,
        maxOutputTokens: params.maxOutputTokens ?? 8192,
        isCustom: params.isCustom ? 1 : 0,
        pricingSource: params.pricingSource || 'default',
        providerId: params.providerId || '',
        // 警告：INSERT 时价格字段为 undefined 会写入 NULL
        priceMissing:
          params.inputCostPerMillion === undefined ||
          params.outputCostPerMillion === undefined,
      });
    }

    const result = await this.getPricing(params.modelId);
    // 价格更新日志（返回前）：记录最终落盘的记录，确认 DB 写入成功且字段完整。
    logger.info('upsertPricing:返回', {
      modelId: params.modelId,
      success: !!result,
      // 最终落盘值（与 UPDATE/INSERT 分支日志对比，确认一致）
      finalInputCost: result?.inputCostPerMillion,
      finalOutputCost: result?.outputCostPerMillion,
      finalContextWindow: result?.contextWindow,
      finalEnabled: result?.enabled,
      finalIsCustom: result?.isCustom,
    });
    return result!;
  }

  /** 获取单个模型 */
  async getPricing(modelId: string): Promise<ModelPricingRecord | undefined> {
    this.ensureInitialized();

    return new Promise<ModelPricingRecord | undefined>((resolve, reject) => {
      this.db!.get(
        `SELECT * FROM ${REGISTRY_TABLE} WHERE model_id = ? AND owner_key = ?`,
        [modelId, this.owner()],
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else if (!row) resolve(undefined);
          else resolve(rowToRecord(row as Record<string, unknown>));
        }
      );
    });
  }

  /** 获取所有模型 */
  async getAllPricing(): Promise<ModelPricingRecord[]> {
    this.ensureInitialized();

    return new Promise<ModelPricingRecord[]>((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${REGISTRY_TABLE} WHERE owner_key = ? ORDER BY model_id ASC`,
        [this.owner()],
        (err: Error | null, rows: unknown[]) => {
          if (err) reject(err);
          else {
            resolve((rows as Record<string, unknown>[]).map(rowToRecord));
          }
        }
      );
    });
  }

  /** 获取所有已启用的模型 */
  async getAllEnabledPricing(): Promise<ModelPricingRecord[]> {
    this.ensureInitialized();

    return new Promise<ModelPricingRecord[]>((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${REGISTRY_TABLE} WHERE enabled = 1 AND owner_key = ? ORDER BY model_id ASC`,
        [this.owner()],
        (err: Error | null, rows: unknown[]) => {
          if (err) reject(err);
          else {
            resolve((rows as Record<string, unknown>[]).map(rowToRecord));
          }
        }
      );
    });
  }

  /** 删除用户自定义模型 */
  async deletePricing(modelId: string): Promise<boolean> {
    this.ensureInitialized();

    return new Promise<boolean>((resolve, reject) => {
      this.db!.run(
        `DELETE FROM ${REGISTRY_TABLE}
          WHERE model_id = ? AND is_custom = 1 AND owner_key = ?`,
        [modelId, this.owner()],
        function (this: SqliteRunContext, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes > 0);
        }
      );
    });
  }

  /** 切换模型启用/停用 */
  async toggleModel(modelId: string): Promise<boolean | null> {
    this.ensureInitialized();

    const record = await this.getPricing(modelId);
    if (!record) return null;

    const newEnabled = record.enabled ? 0 : 1;
    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `UPDATE ${REGISTRY_TABLE} SET enabled = ?, updated_at = ?
          WHERE model_id = ? AND owner_key = ?`,
        [newEnabled, Math.floor(Date.now() / 1000), modelId, this.owner()],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
    return newEnabled === 1;
  }

  /** 删除模型（不限 is_custom） */
  async deleteModel(modelId: string): Promise<boolean> {
    this.ensureInitialized();
    const existing = await this.getPricing(modelId);
    if (!existing) return false;

    await this.runAsync(
      `DELETE FROM ${REGISTRY_TABLE} WHERE model_id = ? AND owner_key = ?`,
      [modelId, this.owner()]
    );
    return true;
  }

  /** 按 UUID 查询模型记录 */
  async getPricingById(id: string): Promise<ModelPricingRecord | undefined> {
    this.ensureInitialized();

    return new Promise<ModelPricingRecord | undefined>((resolve, reject) => {
      this.db!.get(
        `SELECT * FROM ${REGISTRY_TABLE} WHERE id = ? AND owner_key = ?`,
        [id, this.owner()],
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else if (!row) resolve(undefined);
          else resolve(rowToRecord(row as Record<string, unknown>));
        }
      );
    });
  }

  /** 按 UUID 切换模型启用/停用 */
  async toggleModelById(
    id: string
  ): Promise<{ modelId: string; enabled: boolean } | null> {
    this.ensureInitialized();
    const record = await this.getPricingById(id);
    if (!record) return null;

    const newEnabled = record.enabled ? 0 : 1;
    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `UPDATE ${REGISTRY_TABLE} SET enabled = ?, updated_at = ?
          WHERE id = ? AND owner_key = ?`,
        [newEnabled, Math.floor(Date.now() / 1000), id, this.owner()],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
    return { modelId: record.modelId, enabled: newEnabled === 1 };
  }

  /**
   * N-59（2026-09-20）：按 `provider_id` 查引用该供应商的模型（**强绑定**：UUID 形态）。
   * 用于"删除供应商时级联停用"与影响面报备。注意 `provider_id` 存 provider_type
   * （如 `deepseek`）的**松绑定**由 `ProviderRegistry.getByType` 解析，不属本查询语义。
   */
  async getModelsByProviderId(providerId: string): Promise<
    Array<{
      id: string;
      modelId: string;
      displayName: string;
      enabled: boolean;
    }>
  > {
    this.ensureInitialized();

    return new Promise((resolve, reject) => {
      this.db!.all(
        `SELECT id, model_id, display_name, enabled FROM ${REGISTRY_TABLE}
          WHERE provider_id = ? AND owner_key = ?`,
        [providerId, this.owner()],
        (err: Error | null, rows: unknown[]) => {
          if (err) reject(err);
          else
            resolve(
              (rows as Array<Record<string, unknown>>).map((r) => ({
                id: String(r.id),
                modelId: String(r.model_id),
                displayName: String(r.display_name ?? r.model_id),
                enabled: Number(r.enabled) !== 0,
              }))
            );
        }
      );
    });
  }

  /**
   * N-59：**幂等**设置启用状态（按 UUID）。
   * 与 `toggleModelById` 的翻转语义不同 —— 级联停用时若模型本已停用，翻转会把它误启用。
   */
  async setModelEnabledById(
    id: string,
    enabled: boolean
  ): Promise<{ modelId: string; enabled: boolean } | null> {
    this.ensureInitialized();
    const record = await this.getPricingById(id);
    if (!record) return null;

    await this.runAsync(
      `UPDATE ${REGISTRY_TABLE} SET enabled = ?, updated_at = ?
        WHERE id = ? AND owner_key = ?`,
      [enabled ? 1 : 0, Math.floor(Date.now() / 1000), id, this.owner()]
    );
    return { modelId: record.modelId, enabled };
  }

  /** 按 UUID 删除模型 */
  async deleteModelById(id: string): Promise<boolean> {
    this.ensureInitialized();
    const existing = await this.getPricingById(id);
    if (!existing) return false;

    await this.runAsync(
      `DELETE FROM ${REGISTRY_TABLE} WHERE id = ? AND owner_key = ?`,
      [id, this.owner()]
    );
    return true;
  }

  /** 获取模型计数 */
  async getModelCount(): Promise<number> {
    this.ensureInitialized();

    return new Promise<number>((resolve, reject) => {
      this.db!.get(
        `SELECT COUNT(*) as cnt FROM ${REGISTRY_TABLE} WHERE owner_key = ?`,
        [this.owner()],
        (err: Error | null, row: unknown) => {
          if (err) reject(err);
          else resolve((row as Record<string, number>).cnt);
        }
      );
    });
  }

  /** 重新从 YAML 种子数据（覆盖现有种子数据，保留用户自定义数据） */
  async reSeedFromYaml(): Promise<number> {
    this.ensureInitialized();

    try {
      const { loadDefaultModels } = await import('../config/defaultModels.js');
      const data = loadDefaultModels();
      const now = Math.floor(Date.now() / 1000);

      let updated = 0;
      for (const [key, entry] of Object.entries(data.models)) {
        const providerMappings = JSON.stringify(entry.providers || {});
        const capabilities = JSON.stringify(entry.capabilities || []);
        const id = randomUUID();

        // UPSERT: 只覆盖 is_custom=0 的种子行，不更新 id 字段
        await new Promise<void>((resolve, reject) => {
          this.db!.run(
            `INSERT INTO ${REGISTRY_TABLE}
             (id, model_id, display_name, context_window, max_output_tokens,
              capabilities, provider_mappings,
              input_price, output_price, cache_read_price, cache_write_price,
              provider_id, enabled, is_custom, created_at, updated_at, owner_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)
             ON CONFLICT(model_id, owner_key) DO UPDATE SET
              display_name = excluded.display_name,
              context_window = excluded.context_window,
              max_output_tokens = excluded.max_output_tokens,
              capabilities = excluded.capabilities,
              provider_mappings = excluded.provider_mappings,
              input_price = excluded.input_price,
              output_price = excluded.output_price,
              cache_read_price = excluded.cache_read_price,
              cache_write_price = excluded.cache_write_price,
              provider_id = excluded.provider_id,
              updated_at = excluded.updated_at
             WHERE is_custom = 0`,
            [
              id,
              key,
              entry.displayName || key,
              entry.contextWindow || 200000,
              entry.maxOutputTokens || 8192,
              capabilities,
              providerMappings,
              entry.pricing?.inputPer1M || 0,
              entry.pricing?.outputPer1M || 0,
              entry.pricing?.cacheReadPer1M || 0,
              entry.pricing?.cacheWritePer1M || 0,
              Object.keys(entry.providers || {}).find(
                (k) => k !== 'firstParty'
              ) || '',
              now,
              now,
              this.owner(),
            ],
            function (this: { changes: number }, err: Error | null) {
              if (err) reject(err);
              else {
                updated += this.changes || 0;
                resolve();
              }
            }
          );
        });
      }

      logger.info(`YAML 数据重新同步完成：${updated} 条更新`);
      return updated;
    } catch (err) {
      await handleError(err, {
        module: 'ai:models',
        action: 'reSeedFromYaml',
      });
      throw err;
    }
  }
}

/**
 * 进程级门面（**按调用身份**解析实例）。
 *
 * 为什么不是 `getInstance()` 常量：常量在**模块求值**时就把库/实例固定下来，
 * 已认证请求会永远读写本地共享库（`TaskStore` 的 `taskStore` 常量即此缺陷）。
 * 代理在**每次属性访问**时取当前身份对应的实例 ⇒ 32 个调用方零改动。
 */
export const modelPricingService: ModelPricingService = new Proxy(
  {} as unknown as ModelPricingService,
  {
    get(_target, prop) {
      const instance = ModelPricingService.getInstance();
      if (typeof prop === 'symbol') return Reflect.get(instance, prop);
      const value = Reflect.get(instance, prop, instance);
      return typeof value === 'function' ? value.bind(instance) : value;
    },
  }
);

/** 仅测试：关掉并清空租户级实例缓存（**仅供测试**；生产不调用） */
export function resetModelPricingScopedForTest(): void {
  ModelPricingService.resetScopedForTest();
}
