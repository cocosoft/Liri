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
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';
import type { BillingMode, TimeBasedPrice } from '@openliri/kernel/pricing.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import {
  COLUMN_MAP,
  REGISTRY_TABLE,
  rowToRecord,
  type ModelPricingRecord,
  type SqliteRunContext,
  type UpsertPricingParams,
} from './modelPricingSchema';
export type {
  ModelPricingRecord,
  UpsertPricingParams,
} from './modelPricingSchema';
import {
  createRegistryTable,
  migrateBackfillUUIDs,
  migrateOldPricingTable,
  reSeedFromYamlImpl,
  seedFromYamlIfEmpty,
} from './modelPricingPersistence';

const logger = getLogger('ai:pricing');

/** 模型注册表记录（完整字段） */
// 计费模式：按 token / 按次 / 混合 —— 2026-09-30 下沉 core（见文件头 import 说明），此处转出
export type { BillingMode };

// 2026-10-01 下沉 core（`R00-001` 倒挂收口 D-155）：定义移至 `core/pricing.ts`，此处**原样转出**
// ⇒ `@modules/ai` 的 `TimeBasedPrice` 导出名与结构逐字不变。
export type { TimeBasedPrice };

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
    const owner = getRequestPrincipalKey();
    if (this.seededOwners.has(owner)) return;
    await seedFromYamlIfEmpty(this.db!, () => {
      this.seeded = true;
    });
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

      await createRegistryTable(this.db);
      await migrateOldPricingTable(this.db, (sql, params) =>
        this.runAsync(sql, params)
      );
      await migrateBackfillUUIDs(this.db, (sql, params) =>
        this.runAsync(sql, params)
      );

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

  /** Promise 化 db.run */
  private runAsync(sql: string, params: unknown[] = []): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.db!.run(sql, params, (err: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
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
            getRequestPrincipalKey(),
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
            getRequestPrincipalKey(),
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
        [modelId, getRequestPrincipalKey()],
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
        [getRequestPrincipalKey()],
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
        [getRequestPrincipalKey()],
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
        [modelId, getRequestPrincipalKey()],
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
        [
          newEnabled,
          Math.floor(Date.now() / 1000),
          modelId,
          getRequestPrincipalKey(),
        ],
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
      [modelId, getRequestPrincipalKey()]
    );
    return true;
  }

  /** 按 UUID 查询模型记录 */
  async getPricingById(id: string): Promise<ModelPricingRecord | undefined> {
    this.ensureInitialized();

    return new Promise<ModelPricingRecord | undefined>((resolve, reject) => {
      this.db!.get(
        `SELECT * FROM ${REGISTRY_TABLE} WHERE id = ? AND owner_key = ?`,
        [id, getRequestPrincipalKey()],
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
        [
          newEnabled,
          Math.floor(Date.now() / 1000),
          id,
          getRequestPrincipalKey(),
        ],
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
        [providerId, getRequestPrincipalKey()],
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
      [
        enabled ? 1 : 0,
        Math.floor(Date.now() / 1000),
        id,
        getRequestPrincipalKey(),
      ]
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
      [id, getRequestPrincipalKey()]
    );
    return true;
  }

  /** 获取模型计数 */
  async getModelCount(): Promise<number> {
    this.ensureInitialized();

    return new Promise<number>((resolve, reject) => {
      this.db!.get(
        `SELECT COUNT(*) as cnt FROM ${REGISTRY_TABLE} WHERE owner_key = ?`,
        [getRequestPrincipalKey()],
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
    const updated = await reSeedFromYamlImpl(this.db!);
    return updated;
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
