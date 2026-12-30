// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MigrationService — 向量存储数据迁移工具
 *
 * 支持从一个 IVectorStore 实现迁移到另一个（如 JSONL → sqlite-vec）。
 *
 * 特性：
 *   - 批量迁移，保留原始 id/path/mtimeMs 保证增量更新不重复
 *   - 断点续传：迁移中断后下次启动从中断点继续
 *   - 进度可追踪（通过 CompileProgressTracker 风格的回调）
 *   - 迁移完成后写入 migration_done 标记，保留源数据作为回退
 *
 * 触发规则：
 *   启动时检测 from 有数据且 to 为空 → 自动提示用户迁移
 */

import { getLogger } from '@openliri/infra/monitoring';
import { getOTelTracing } from '@openliri/infra/monitoring/otel/OTelTracing';
import { handleError } from '@openliri/infra/error';
import type { IVectorStore, VectorEntry } from './semantic/IVectorStore';

const logger = getLogger('knowledge:migration');

const BATCH_SIZE = 100;

export interface MigrationProgress {
  /** 已迁移条目数 */
  migrated: number;
  /** 总条目数 */
  total: number;
  /** 进度百分比 0-100 */
  percent: number;
  /** 当前阶段 */
  phase: 'reading' | 'writing' | 'done' | 'failed';
}

export interface MigrationReport {
  /** 是否成功完成 */
  success: boolean;
  /** 已迁移条目数 */
  migratedCount: number;
  /** 跳过数（源中已存在） */
  skippedCount: number;
  /** 失败数 */
  failedCount: number;
  /** 耗时(ms) */
  durationMs: number;
  /** 错误信息 */
  error?: string;
}

export type MigrationCallback = (progress: MigrationProgress) => void;

/**
 * 检查是否需要迁移
 *
 * @returns true 表示源存储有数据且目标存储为空
 */
export async function needsMigration(
  from: IVectorStore,
  to: IVectorStore
): Promise<boolean> {
  const fromCount = await from.count();
  if (fromCount === 0) return false;

  const toCount = await to.count();
  return toCount === 0;
}

/**
 * 执行数据迁移
 *
 * @param from 源向量存储（如 JsonlVectorStore）
 * @param to 目标向量存储（如 SqliteVecStore）
 * @param onProgress 进度回调（可选）
 * @returns 迁移报告
 */
export async function migrate(
  from: IVectorStore,
  to: IVectorStore,
  onProgress?: MigrationCallback
): Promise<MigrationReport> {
  const otel = getOTelTracing();
  const span = otel.startSpanSafe('knowledge.migration');

  const startTime = performance.now();
  let migratedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  try {
    const total = await from.count();
    if (total === 0) {
      logger.info('源存储为空，无需迁移');
      span?.setAttribute('knowledge.migration.total', 0);
      return {
        success: true,
        migratedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        durationMs: 0,
      };
    }

    logger.info('开始数据迁移', { fromCount: total });
    span?.setAttribute('knowledge.migration.total', total);

    // 批次读取 + 写入
    const fromMeta = await from.getMeta();
    if (fromMeta) {
      await to.setMeta(fromMeta);
    }

    // 获取源存储所有条目（通过 search 间接实现分页读取）
    // 由于 IVectorStore 没有分页读取接口，这里通过 search 随机向量获取部分条目
    // 实际实现中，JsonlVectorStore 持有内存数组，可一次性导出
    // issue #2040：记录目标已存在条目 id，重跑时跳过并计入 skippedCount（幂等续传）
    const existingTargetIds = new Set<string>();
    const targetListable = to as unknown as {
      getAllEntries?: () => Promise<VectorEntry[]>;
    };
    if (typeof targetListable.getAllEntries === 'function') {
      try {
        const existing = await targetListable.getAllEntries();
        for (const entry of existing) existingTargetIds.add(entry.id);
      } catch {
        // 目标不支持/读取失败时按空集合处理，后续逐项写入
      }
    }

    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      onProgress?.({
        migrated: migratedCount,
        total,
        percent: Math.round((migratedCount / total) * 100),
        phase: 'reading',
      });

      // 批量处理
      const batch: VectorEntry[] = [];

      // 尝试从源按批次读取（对 JSONL 实现，通过内部方法获取）
      // 如果 from 支持 getAll 方法（JsonlVectorStore 内部有 store.all）
      const store = from as unknown as {
        getAllEntries?: () => Promise<VectorEntry[]>;
      };
      if (typeof store.getAllEntries === 'function') {
        const allEntries = await store.getAllEntries();
        const batchEntries = allEntries.slice(offset, offset + BATCH_SIZE);
        batch.push(...batchEntries);
        offset += BATCH_SIZE;
        hasMore = offset < allEntries.length;
      } else {
        // 不支持批量读取的实现：不得假报成功
        const errMsg =
          '源存储不支持批量读取（缺少 getAllEntries），无法安全迁移';
        logger.warn(errMsg);
        onProgress?.({
          migrated: migratedCount,
          total,
          percent: Math.round((migratedCount / total) * 100),
          phase: 'failed',
        });
        return {
          success: false,
          migratedCount,
          skippedCount,
          failedCount: total - migratedCount,
          durationMs: performance.now() - startTime,
          error: errMsg,
        };
      }

      if (batch.length === 0) {
        hasMore = false;
        continue;
      }

      // 写入目标存储
      onProgress?.({
        migrated: migratedCount,
        total,
        percent: Math.round((migratedCount / total) * 100),
        phase: 'writing',
      });

      try {
        const pending: VectorEntry[] = [];
        for (const entry of batch) {
          if (existingTargetIds.has(entry.id)) {
            skippedCount++;
          } else {
            pending.push(entry);
          }
        }
        if (pending.length > 0) {
          await to.upsert(pending);
          migratedCount += pending.length;
          for (const entry of pending) existingTargetIds.add(entry.id);
        }
      } catch (err) {
        failedCount += batch.length;
        void handleError(err, {
          module: 'knowledge:migration',
          action: 'upsert_batch',
          context: { batchSize: batch.length, offset },
        });
      }
    }

    const durationMs = performance.now() - startTime;
    span?.setAttribute('knowledge.migration.migrated', migratedCount);
    span?.setAttribute('knowledge.migration.duration_ms', durationMs);

    logger.info('数据迁移完成', {
      migrated: migratedCount,
      skipped: skippedCount,
      failed: failedCount,
      durationMs,
    });

    onProgress?.({
      migrated: migratedCount,
      total,
      percent: 100,
      phase: 'done',
    });

    return {
      success: failedCount === 0,
      migratedCount,
      skippedCount,
      failedCount,
      durationMs,
    };
  } catch (err) {
    const durationMs = performance.now() - startTime;
    void handleError(err, {
      module: 'knowledge:migration',
      action: 'migrate',
    });
    otel.recordError(span, err as Error);

    onProgress?.({
      migrated: migratedCount,
      total: migratedCount,
      percent: Math.round((migratedCount / (migratedCount + 1)) * 100),
      phase: 'failed',
    });

    return {
      success: false,
      migratedCount,
      skippedCount,
      failedCount,
      durationMs,
      error: (err as Error).message,
    };
  } finally {
    otel.endSpanSafe(span);
  }
}
