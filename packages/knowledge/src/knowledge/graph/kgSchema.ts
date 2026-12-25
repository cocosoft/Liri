/**
 * 知识图谱 kg_edges 表 DDL / 迁移（从 KnowledgeGraph 拆出）。
 */
import type { Database } from '@openliri/infra/external';
import type { SimpleMutex } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:graph:schema');

/** kg_edges 表名 */
export const KG_EDGES_TABLE = 'kg_edges';

/**
 * 创建 kg_edges 表及其索引，并兼容旧库补齐 domain/owner_key 列。
 */
export async function ensureKgEdgesSchema(
  db: Database,
  dbMutex: SimpleMutex
): Promise<void> {
  await dbMutex.run<void>(() => {
    return new Promise((resolve, reject) => {
      db.run(
        `CREATE TABLE IF NOT EXISTS ${KG_EDGES_TABLE} (
          edge_id     TEXT NOT NULL,
          from_id     TEXT NOT NULL,
          to_id       TEXT NOT NULL,
          edge_type   TEXT NOT NULL,
          direction   TEXT NOT NULL DEFAULT 'directed',
          domain      TEXT DEFAULT '',
          attributes  TEXT DEFAULT '{}',
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          owner_key   TEXT NOT NULL DEFAULT 'local:local',
          PRIMARY KEY (edge_id, owner_key)
        )`,
        (err: Error | null) => {
          if (err) {
            reject(err);
            return;
          }

          // 并行创建索引
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_kg_from ON ${KG_EDGES_TABLE}(from_id)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_kg_to ON ${KG_EDGES_TABLE}(to_id)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_kg_type ON ${KG_EDGES_TABLE}(edge_type)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_kg_domain ON ${KG_EDGES_TABLE}(domain)`
          );

          // 迁移：为旧表添加 domain 列（若不存在）
          db.run(
            `ALTER TABLE ${KG_EDGES_TABLE} ADD COLUMN domain TEXT DEFAULT ''`,
            (alterErr) => {
              if (alterErr && !alterErr.message.includes('duplicate column')) {
                logger.warning('添加 domain 列失败（非致命，可能已存在）', {
                  error: alterErr.message,
                });
              }
            }
          );

          // 迁移：为旧表添加 owner_key 列（租户库 §6.1；旧库全 `local:local` ⇒ 不碰撞）
          db.run(
            `ALTER TABLE ${KG_EDGES_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
            (alterErr) => {
              if (alterErr && !alterErr.message.includes('duplicate column')) {
                logger.warning('添加 owner_key 列失败（非致命，可能已存在）', {
                  error: alterErr.message,
                });
              }
            }
          );

          resolve();
        }
      );
    });
  });
}
