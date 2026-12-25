/**
 * FAQ 表 DDL / 索引 / 归属列迁移（从 FAQService 拆出）。
 */
import type { Database } from '@openliri/infra/external';
import type { SimpleMutex } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:faq:schema');

export async function ensureFaqSchema(
  db: Database,
  dbMutex: SimpleMutex,
  table: string
): Promise<void> {
  await dbMutex.run<void>(() => {
    return new Promise((resolve, reject) => {
      db.run(
        `CREATE TABLE IF NOT EXISTS ${table} (
          id               TEXT PRIMARY KEY,
          owner_key        TEXT NOT NULL DEFAULT 'local:local',
          knowledge_base   TEXT NOT NULL,
          question         TEXT NOT NULL,
          similar_questions TEXT DEFAULT '[]',
          answer           TEXT NOT NULL,
          tags             TEXT DEFAULT '[]',
          category         TEXT DEFAULT '',
          enabled          INTEGER DEFAULT 1,
          recommended      INTEGER DEFAULT 0,
          content_hash     TEXT NOT NULL,
          embedding_status TEXT DEFAULT 'pending',
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL
        )`,
        (err: Error | null) => {
          if (err) {
            reject(err);
            return;
          }
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_faq_base ON ${table}(knowledge_base)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_faq_hash ON ${table}(content_hash)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_faq_category ON ${table}(knowledge_base, category)`
          );
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_faq_enabled ON ${table}(knowledge_base, enabled)`
          );
          // 归属列走索引（2026-10-25）：list / search / count 以 owner_key 起手过滤
          db.run(
            `CREATE INDEX IF NOT EXISTS idx_faq_owner ON ${table}(owner_key, knowledge_base)`
          );
          // 补 owner_key 列（2026-10-25，租户级 DB §6.1）：已建表的库没有该列。
          // sqlite3 db.run 无回调时静默吞错 ⇒ 必须传回调判成败，duplicate column 过滤。
          db.run(
            `ALTER TABLE ${table} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
            (alterErr: Error | null) => {
              if (alterErr && !/duplicate column/i.test(alterErr.message)) {
                logger.warn('faq_entries 补 owner_key 失败', {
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
}
