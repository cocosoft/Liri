/**
 * 2026-12-26（Phase 8 存储治理）：FTS 派生索引孤儿分片清理。
 *
 * 会话事实源只在 `data/sessions` 与 `data/session-kernel`；FTS 索引是可重建派生投影。
 * 旧实现没有无主分片巡检，已删除/测试会话的 shard 长期留在 manifest 与磁盘上
 *（实测 885/1111 分片无对应会话，约 831MB）。
 */
import { promises as fs } from 'node:fs';
import { FTSIndexStore } from '../persistence/FTSIndexStore';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('session:maintenance:fts-index');

export interface CollectKnownSessionIdsParams {
  sessionsDir: string;
  kernelDir: string;
}

/** 扫描 sessions 分区目录与 session-kernel `s_<id>` 目录，产出当前仍存在的会话 ID 集合 */
export async function collectKnownSessionIds(
  params: CollectKnownSessionIdsParams
): Promise<Set<string>> {
  const known = new Set<string>();
  try {
    const partitions = await fs.readdir(params.sessionsDir, {
      withFileTypes: true,
    });
    for (const partition of partitions) {
      if (!partition.isDirectory() || partition.name === '.trash') continue;
      const partitionPath = `${params.sessionsDir}/${partition.name}`;
      try {
        const entries = await fs.readdir(partitionPath, {
          withFileTypes: true,
        });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === '.trash') continue;
          known.add(entry.name);
        }
      } catch (err) {
        // @ignore-catch — 单个分区不可读不影响其它分区已知集合
        logger.debug('读取 sessions 分区失败，跳过', {
          partition: partition.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    // @ignore-catch — sessions 目录缺失/不可读按空集合处理
    logger.warn('读取 sessions 目录失败，已知会话集合降级', {
      dir: params.sessionsDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const kernelEntries = await fs.readdir(params.kernelDir, {
      withFileTypes: true,
    });
    for (const entry of kernelEntries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('s_')) known.add(entry.name.slice(2));
    }
  } catch (err) {
    // @ignore-catch — session-kernel 目录缺失/不可读按空集合处理
    logger.debug('读取 session-kernel 目录失败，跳过', {
      dir: params.kernelDir,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return known;
}

export interface PruneOrphanFtsShardsParams {
  indexDir: string;
  sessionsDir: string;
  kernelDir: string;
  dryRun?: boolean;
}

export interface PruneOrphanFtsShardsResult {
  removedIds: string[];
  removedCount: number;
  removedBytes: number;
  keptCount: number;
  protectedIds: string[];
  error?: string;
}

export async function pruneOrphanFtsShards(
  params: PruneOrphanFtsShardsParams
): Promise<PruneOrphanFtsShardsResult> {
  const result: PruneOrphanFtsShardsResult = {
    removedIds: [],
    removedCount: 0,
    removedBytes: 0,
    keptCount: 0,
    protectedIds: [],
  };
  try {
    const store = new FTSIndexStore(params.indexDir);
    const manifest = await store.readManifest();
    const known = await collectKnownSessionIds({
      sessionsDir: params.sessionsDir,
      kernelDir: params.kernelDir,
    });
    const ids = Object.keys(manifest.shards);
    for (const id of ids) {
      if (id.startsWith('__')) {
        result.protectedIds.push(id);
        result.keptCount += 1;
        continue;
      }
      if (known.has(id)) {
        result.keptCount += 1;
        continue;
      }
      let bytes = 0;
      try {
        const stat = await fs.stat(store.shardPath(id));
        bytes = stat.size;
      } catch {
        // @ignore-catch — 分片文件缺失按 0 字节统计，manifest 条目仍清理
      }
      if (params.dryRun !== true) {
        await store.removeShard(id);
      }
      result.removedIds.push(id);
      result.removedBytes += bytes;
    }
    if (params.dryRun !== true && result.removedIds.length > 0) {
      await store.flushManifest();
    }
    result.removedCount = result.removedIds.length;
    if (result.removedCount > 0) {
      logger.info('FTS 孤儿分片清理完成', {
        removedCount: result.removedCount,
        removedBytes: result.removedBytes,
        keptCount: result.keptCount,
        protectedCount: result.protectedIds.length,
        dryRun: params.dryRun === true,
      });
    }
    return result;
  } catch (err) {
    // @ignore-catch — 派生索引维护失败不影响事实源与会话读取
    result.error = err instanceof Error ? err.message : String(err);
    logger.warn('FTS 孤儿分片清理失败，跳过本轮', {
      indexDir: params.indexDir,
      error: result.error,
    });
    return result;
  }
}
