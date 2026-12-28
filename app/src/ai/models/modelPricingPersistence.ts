/**
 * ModelPricingService 初始化建表/迁移/YAML 种子持久化辅助（P2 切片 48 / issue #1803）
 */
import { Database } from '@openliri/infra/external';
import { randomUUID } from 'crypto';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  COLUMN_MAP,
  OLD_PRICING_TABLE,
  REGISTRY_TABLE,
  rowToRecord,
} from './modelPricingSchema';

const logger = getLogger('ai:pricing');

type RunAsync = (sql: string, params?: unknown[]) => Promise<void>;

export async function createRegistryTable(db: Database): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    db.run(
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
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN max_pixels INTEGER NOT NULL DEFAULT 0`,
      () => resolve()
    );
  });

  // 兼容旧列：尝试添加可能缺失的 is_custom 列（已存在的库）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN is_custom INTEGER NOT NULL DEFAULT 0`,
      () => resolve()
    );
  });

  // 兼容旧列：尝试添加可能缺失的 id 列（已存在的库）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN id TEXT NOT NULL DEFAULT ''`,
      () => resolve()
    );
  });

  // 兼容旧列：尝试添加可能缺失的 cost_multiplier 列（已存在的库）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN cost_multiplier REAL NOT NULL DEFAULT 1.0`,
      () => resolve()
    );
  });

  // 兼容旧列：尝试添加可能缺失的 pricing_source 列（已存在的库）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN pricing_source TEXT NOT NULL DEFAULT 'default'`,
      () => resolve()
    );
  });

  // 兼容旧列：计费模式（token / per_request / token_and_per_request）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'token'`,
      () => resolve()
    );
  });

  // 兼容旧列：按次计价单价（美元/请求）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN price_per_request REAL NOT NULL DEFAULT 0`,
      () => resolve()
    );
  });

  // 兼容旧列：分时价格（JSON 数组）
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN time_based_pricing TEXT NOT NULL DEFAULT '[]'`,
      () => resolve()
    );
  });

  // 兼容旧库：归属列（租户库 §6.1 / §8-#14）。旧库（单身份）补列默认 `local:local`
  // ⇒ 行为不变；`ALTER` 不能改主键（旧库仍是 `model_id` 单列），本地单身份不碰撞。
  await new Promise<void>((resolve) => {
    db.run(
      `ALTER TABLE ${REGISTRY_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
      () => resolve()
    );
  });

  // UUID 唯一索引（仅非空值）
  await new Promise<void>((resolve) => {
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_model_registry_id ON ${REGISTRY_TABLE}(id) WHERE id IS NOT NULL AND id != ''`,
      () => resolve()
    );
  });

  // 旧库主键仍是单列 `model_id`（SQLite ALTER 改不了主键）⇒ 补建与
  // `ON CONFLICT(model_id, owner_key)` 匹配的唯一索引（同 SessionRouterStore 修法），
  // 否则旧库 reSeedFromYaml 会报 ON CONFLICT 约束不匹配。新库复合主键已满足。
  const tableColumns = await new Promise<Array<{ name: string; pk: number }>>(
    (resolve, reject) => {
      db.all(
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
      db.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS ux_${REGISTRY_TABLE}_owner
           ON ${REGISTRY_TABLE}(model_id, owner_key)`,
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
  }

  logger.info('model_registry 表创建/验证完成');
}

/** 为存量记录回填 UUID（事务包裹，避免逐条 COMMIT） */
export async function migrateBackfillUUIDs(
  db: Database,
  runAsync: RunAsync
): Promise<void> {
  // 维护动作：跨用户回填（`owner_key` 一并取出，UPDATE 用它精确定位
  // —— 同租户两用户可能有同名 `model_id`，只按 model_id 更新会撞 UUID 唯一索引）
  const rows = await new Promise<{ model_id: string; owner_key: string }[]>(
    (resolve, reject) => {
      db.all(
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
  await runAsync('BEGIN TRANSACTION');
  try {
    for (const row of rows) {
      await runAsync(
        `UPDATE ${REGISTRY_TABLE} SET id = ? WHERE model_id = ? AND owner_key = ?`,
        [randomUUID(), row.model_id, row.owner_key]
      );
    }
    await runAsync('COMMIT');
    logger.info(`已完成 ${rows.length} 条模型记录 UUID 回填`);
  } catch (err) {
    // @ignore-catch — ROLLBACK失败不影响已抛出的原始异常
    await runAsync('ROLLBACK').catch(() => {});
    throw err;
  }
}

/** 迁移旧 model_pricing 表数据到 model_registry，然后删除旧表 */
export async function migrateOldPricingTable(
  db: Database,
  runAsync: RunAsync
): Promise<void> {
  // 检查旧表是否存在
  const tableExists = await new Promise<boolean>((resolve, reject) => {
    db.get(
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
    db.get(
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
      db.run(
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
      db.all(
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
      db.run(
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
        db.run(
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
            getRequestPrincipalKey(),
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
    db.run(`DROP TABLE IF EXISTS ${OLD_PRICING_TABLE}`, (err: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
  });

  logger.info(
    `旧 model_pricing 表已迁移：${migrated}/${oldRows.length} 条记录 → model_registry，旧表已删除`
  );
}

/** 首次启动时从 YAML 种子数据到 DB（种子按**归属者**各自播种） */
export async function seedFromYamlIfEmpty(
  db: Database,
  markSeeded: () => void
): Promise<void> {
  const count = await new Promise<number>((resolve, reject) => {
    db.get(
      `SELECT COUNT(*) as cnt FROM ${REGISTRY_TABLE} WHERE owner_key = ?`,
      [getRequestPrincipalKey()],
      (err: Error | null, row: unknown) => {
        if (err) reject(err);
        else resolve((row as Record<string, number>).cnt);
      }
    );
  });

  if (count > 0) {
    markSeeded();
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
        db.run(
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
            Object.keys(providerMappings).find((k) => k !== 'firstParty') || '',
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
      seeded++;
    }

    markSeeded();
    logger.info(`已从 YAML 种子 ${seeded} 个模型到 model_registry 表`);
  } catch (err) {
    void handleError(err, {
      module: 'ai:pricing',
      action: 'seedFromYaml',
    });
  }
}

export async function reSeedFromYamlImpl(db: Database): Promise<number> {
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
        db.run(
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
            getRequestPrincipalKey(),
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
