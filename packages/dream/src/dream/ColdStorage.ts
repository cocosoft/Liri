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
 * ColdStorage — 记忆冷存储归档
 *
 * 将超过 60 天无更新的记忆从活动记忆中移出，
 * 归档到 .cold 文件中，减轻 LLM 上下文膨胀。
 */

import { resolveDataSubDir } from '@openliri/infra/environment';
import { dirname, join, resolve } from 'path';
import { readFile } from 'fs/promises';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { withMemoryWriteLock } from '@openliri/infra/memory/utils/MemoryWriteLock';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('dream:coldStorage');

/** 冷存储阈值：60 天无更新 */
const COLD_THRESHOLD_MS = 60 * 24 * 60 * 60 * 1000;

interface ArchivedMemory {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  archivedAt: number;
}

interface ColdMemorySource {
  id: string;
  content: string;
  metadata?: unknown;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 按存储路径串行化所有 read-modify-write 变更。
 *
 * archive / archiveBatch / restore / remove 都会先读全量再写回；并发执行时
 * 后写者会覆盖先写者（真机证据：N 条并发归档最终只剩 1 条）。队列以解析后的
 * 存储路径为键，覆盖同一路径上的多个 ColdStorage 实例。
 */
const storageMutationQueues = new Map<string, Promise<void>>();

async function serializeStorageMutation<T>(
  storagePath: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = storageMutationQueues.get(storagePath) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  const tail = previous.then(() => gate);
  storageMutationQueues.set(storagePath, tail);
  await previous;
  try {
    // GitHub #658：进程内串行 + 跨进程写锁
    return await withMemoryWriteLock(dirname(storagePath), task);
  } finally {
    release();
    if (storageMutationQueues.get(storagePath) === tail) {
      storageMutationQueues.delete(storagePath);
    }
  }
}

/**
 * 冷存储管理类
 * 使用 JSON 文件存储归档的记忆
 */
export class ColdStorage {
  private storagePath: string;

  constructor(storagePath?: string) {
    this.storagePath = resolve(
      storagePath ?? join(resolveDataSubDir('dream'), 'cold_memories.json')
    );
  }

  /** 归档单条记忆 */
  async archive(memory: ColdMemorySource): Promise<void> {
    await this.archiveBatch([memory]);
  }

  /**
   * 批量归档（单次 read-modify-write 事务）。
   *
   * 整批只写一次文件：写入失败时整批均未提交，调用方可据此保留全部源记忆。
   */
  async archiveBatch(memories: ColdMemorySource[]): Promise<void> {
    if (memories.length === 0) return;

    await serializeStorageMutation(this.storagePath, async () => {
      const existing = await this.readAll();
      for (const memory of memories) {
        const entry: ArchivedMemory = {
          id: memory.id,
          content: memory.content,
          metadata: (memory.metadata || {}) as Record<string, unknown>,
          createdAt: memory.createdAt.toISOString(),
          updatedAt: memory.updatedAt.toISOString(),
          archivedAt: Date.now(),
        };
        const idx = existing.findIndex((m) => m.id === entry.id);
        if (idx >= 0) {
          existing[idx] = entry;
        } else {
          existing.push(entry);
        }
      }
      await this.writeAll(existing);
    });
  }

  /** 恢复单条记忆 */
  async restore(memoryId: string): Promise<ArchivedMemory | null> {
    return serializeStorageMutation(this.storagePath, async () => {
      const existing = await this.readAll();
      const idx = existing.findIndex((m) => m.id === memoryId);
      if (idx < 0) return null;

      const [entry] = existing.splice(idx, 1);
      await this.writeAll(existing);
      return entry;
    });
  }

  /** 从冷存储删除指定记忆 */
  async remove(memoryId: string): Promise<void> {
    await serializeStorageMutation(this.storagePath, async () => {
      const existing = await this.readAll();
      const filtered = existing.filter((m) => m.id !== memoryId);
      if (filtered.length !== existing.length) {
        await this.writeAll(filtered);
      }
    });
  }

  /** 获取所有归档记忆 ID */
  async getArchivedIds(): Promise<Set<string>> {
    const existing = await this.readAll();
    return new Set(existing.map((m) => m.id));
  }

  /** 获取归档记忆总数 */
  async count(): Promise<number> {
    const existing = await this.readAll();
    return existing.length;
  }

  private async readAll(): Promise<ArchivedMemory[]> {
    try {
      const data = await readFile(this.storagePath, 'utf-8');
      const parsed: unknown = JSON.parse(data);
      // GitHub #657：合法 JSON 但非数组/含非法条目 ⇒ 回退/过滤，避免后续 TypeError
      if (!Array.isArray(parsed)) {
        logger.warn('冷存储文件形状不合法，回退空数组');
        return [];
      }
      return parsed.filter(
        (item): item is ArchivedMemory =>
          !!item && typeof item === 'object' && !Array.isArray(item)
      );
    } catch (err) {
      // 冷存储文件不存在 = 首次运行尚无归档，属正常状态，不报 error
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        void handleError(new Error('读取冷存储文件失败'), {
          module: 'dream:coldstorage',
          action: 'readAll',
        });
      }
      return [];
    }
  }

  private async writeAll(memories: ArchivedMemory[]): Promise<void> {
    await writeFileAtomic(this.storagePath, JSON.stringify(memories, null, 2));
  }
}

/**
 * 清理过期记忆，移入冷存储
 * @param memoryManager MemoryManager 实例
 * @returns 归档的记忆数量
 */
export async function pruneOldMemories(
  memoryManager: {
    getAllMemories(): Promise<
      Array<{
        id: string;
        content: string;
        metadata: unknown;
        createdAt: Date;
        updatedAt: Date;
      }>
    >;
    deleteMemory(id: string): Promise<void>;
  },
  coldStorage: ColdStorage = new ColdStorage()
): Promise<number> {
  const all = await memoryManager.getAllMemories();
  const now = Date.now();

  // Phase 1: 收集待归档记忆
  const toArchive: Array<{
    id: string;
    content: string;
    metadata: unknown;
    createdAt: Date;
    updatedAt: Date;
  }> = [];

  // 获取已归档的 ID 集合（避免重复归档）
  const archivedIds = await coldStorage.getArchivedIds();

  for (const m of all) {
    const age = now - m.updatedAt.getTime();
    if (age > COLD_THRESHOLD_MS && !archivedIds.has(m.id)) {
      // 跳过已标记为弃用的记忆（它们不会出现在活跃记忆中）
      const deprecated = (m.metadata as Record<string, unknown>)?.deprecatedBy;
      if (!deprecated) {
        toArchive.push(m);
      }
    }
  }

  if (toArchive.length === 0) return 0;

  // Phase 2: 整批一次事务写入；写入失败则保留全部源记忆
  try {
    await coldStorage.archiveBatch(toArchive);
  } catch (err) {
    logger.warn('冷存储归档写入失败，保留全部源记忆', {
      count: toArchive.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }

  // Phase 3: 只有已确认提交到冷存储的 ID 才删除源记忆
  const committedIds = await coldStorage.getArchivedIds();
  const succeeded = toArchive.filter((m) => committedIds.has(m.id));
  if (succeeded.length < toArchive.length) {
    logger.warn('部分记忆未在冷存储中确认，跳过其源记忆删除', {
      expected: toArchive.length,
      committed: succeeded.length,
    });
  }

  const deleteResults = await Promise.allSettled(
    succeeded.map((m) => memoryManager.deleteMemory(m.id))
  );

  let deletedCount = 0;
  for (const result of deleteResults) {
    if (result.status === 'fulfilled') {
      deletedCount++;
    }
  }

  if (deletedCount > 0) {
    logger.info(`[ColdStorage] 已将 ${deletedCount} 条旧记忆归档到冷存储`);
  }

  return deletedCount;
}
