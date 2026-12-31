/**
 * #2744：FileRegistry.computeStats 合并为单条条件聚合，且必须沿用 listFiles 的筛选条件。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { FileRegistry } from '@openliri/service/services/file/FileRegistry';

const registry = FileRegistry.getInstance(':memory:');
const internals = registry as unknown as {
  runAsync: (sql: string, params?: unknown[]) => Promise<void>;
};

afterEach(async () => {
  await registry.close();
});

describe('#2744 FileRegistry 聚合统计', () => {
  it('单条聚合得到全量统计，筛选查询的 stats 与条件一致', async () => {
    await registry.initDatabase();
    await internals.runAsync(
      `WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM cnt WHERE x<300)
       INSERT INTO file_files
         (file_id, original_name, saved_name, saved_path, md5, size, mime_type,
          source, source_id, store_zone, media_type, description,
          is_archive, archive_parent_id, ref_count, is_deleted,
          created_at, updated_at)
       SELECT 'f'||x,
              'file-'||x||'.txt',
              'saved-'||x||'.txt',
              '/tmp/saved-'||x||'.txt',
              'md5-'||x,
              100,
              'text/plain',
              CASE WHEN x % 2 = 0 THEN 'web' ELSE 'upload' END,
              '',
              CASE WHEN x % 10 = 0 THEN 'media' ELSE 'inbound' END,
              '',
              '',
              CASE WHEN x % 20 = 0 THEN 1 ELSE 0 END,
              '',
              1,
              0,
              strftime('%s','now'),
              strftime('%s','now')
       FROM cnt`
    );

    const startedAt = performance.now();
    const stats = await registry.getStats();
    expect(performance.now() - startedAt).toBeLessThan(200);
    expect(stats).toMatchObject({
      totalFiles: 300,
      totalSize: 30_000,
      todayCount: 300,
      mediaCount: 30,
      mediaSize: 3_000,
      archiveCount: 15,
      dedupSaved: 0,
      dedupSavedSize: 0,
    });

    const filtered = await registry.listFiles({
      source: 'web',
      limit: 10,
    });
    expect(filtered.total).toBe(150);
    expect(filtered.stats.totalFiles).toBe(150);
    expect(filtered.stats.totalSize).toBe(15_000);
    // media(x%10==0) 与 archive(x%20==0) 都是偶数，全部落在 source='web' 的 150 条内
    expect(filtered.stats.mediaCount).toBe(30);
    expect(filtered.stats.archiveCount).toBe(15);
  });
});
