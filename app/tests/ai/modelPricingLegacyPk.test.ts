// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Issue #238：旧库 model_registry 主键为单列 model_id（无 owner_key）时，
 * 必须补建 (model_id, owner_key) 唯一索引，否则 reSeedFromYaml 的
 * ON CONFLICT(model_id, owner_key) 会报约束不匹配。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@openliri/infra/external';

import { ModelPricingService } from '../../src/ai/models/ModelPricingService';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows：句柄释放滞后 ⇒ 交给系统临时目录清理
    }
  }
});

async function createLegacyDb(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'model-pricing-legacy-'));
  dirs.push(dir);
  const dbPath = join(dir, 'app.db');
  const legacy = await new Promise<Database>((resolve, reject) => {
    const db = new Database(dbPath, (err: Error | null) =>
      err ? reject(err) : resolve(db)
    );
  });
  const exec = (sql: string) =>
    new Promise<void>((resolve, reject) => {
      legacy.run(sql, (err: Error | null) => (err ? reject(err) : resolve()));
    });

  await exec(`CREATE TABLE model_registry (
    id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    context_window INTEGER NOT NULL DEFAULT 200000,
    max_output_tokens INTEGER NOT NULL DEFAULT 8192,
    max_pixels INTEGER NOT NULL DEFAULT 0,
    capabilities TEXT NOT NULL DEFAULT '[]',
    provider_mappings TEXT NOT NULL DEFAULT '{}',
    input_price REAL NOT NULL DEFAULT 0,
    output_price REAL NOT NULL DEFAULT 0,
    cache_read_price REAL NOT NULL DEFAULT 0,
    cache_write_price REAL NOT NULL DEFAULT 0,
    cost_multiplier REAL NOT NULL DEFAULT 1.0,
    pricing_source TEXT NOT NULL DEFAULT 'default',
    provider_id TEXT NOT NULL DEFAULT '',
    billing_mode TEXT NOT NULL DEFAULT 'token',
    price_per_request REAL NOT NULL DEFAULT 0,
    time_based_pricing TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    is_custom INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  )`);
  await exec(`INSERT INTO model_registry
    (id, model_id, display_name, capabilities, provider_mappings,
     input_price, output_price, cache_read_price, cache_write_price,
     enabled, is_custom, created_at, updated_at)
    VALUES ('legacy-id', 'deepseek-chat', 'legacy-old', '[]', '{}',
            0, 0, 0, 0, 1, 0, 0, 0)`);
  await new Promise<void>((resolve, reject) =>
    legacy.close((err: Error | null) => (err ? reject(err) : resolve()))
  );
  return dbPath;
}

describe('model_registry 旧库主键兼容（Issue #238）', () => {
  it('补建 (model_id, owner_key) 唯一索引后 reSeedFromYaml 可正常 upsert', async () => {
    const dbPath = await createLegacyDb();
    const svc = ModelPricingService.getInstance(dbPath);
    try {
      await svc.initialize();
      const updated = await svc.reSeedFromYaml();
      expect(updated).toBeGreaterThan(0);

      const rec = await svc.getPricing('deepseek-chat');
      expect(rec?.displayName).not.toBe('legacy-old');
    } finally {
      svc.close();
    }

    const verify = await new Promise<Database>((resolve, reject) => {
      const db = new Database(dbPath, (err: Error | null) =>
        err ? reject(err) : resolve(db)
      );
    });
    const indexes = await new Promise<Array<{ name: string }>>(
      (resolve, reject) => {
        verify.all(
          `PRAGMA index_list(model_registry)`,
          (err: Error | null, rows: unknown) =>
            err ? reject(err) : resolve((rows ?? []) as Array<{ name: string }>)
        );
      }
    );
    await new Promise<void>((resolve, reject) =>
      verify.close((err: Error | null) => (err ? reject(err) : resolve()))
    );
    expect(indexes.map((i) => i.name)).toContain('ux_model_registry_owner');
  });
});
