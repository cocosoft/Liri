import { promises as fs, constants } from 'fs';
import { existsSync } from 'fs';
import { join, dirname, resolve, relative, isAbsolute } from 'path';
import matter from 'gray-matter';
// C1（2026-10-09）：记忆 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { glob } from 'glob';
import type { Memory } from '../types/Memory';
import {
  createMemoryMetadata,
  normalizeRuleNote,
} from '../types/MemoryMetadata';
import { formatMemoryFreshnessTag } from '../services/memoryFreshness';
import type { RuleNote } from '../types/MemoryMetadata';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  MEMORY_BATCH_RETRY_BASE_DELAY_MS,
  MEMORY_BATCH_RETRY_MAX_DELAY_MS,
} from '@openliri/infra/constants';
import {
  ensureDir,
  resolveMemoryDir,
  resolveDbPath,
} from '@openliri/infra/environment';
import { Database } from '@openliri/infra/external';
import { registerShutdownHandler } from '@openliri/infra/utils/gracefulShutdown';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { getMemoryDriftDetector } from '../MemoryDriftDetector';
import { assertMemoryContentHasNoSecrets } from '../scanners/MemorySecretScanner';
import { normalizeMemoryTags } from '../utils/MemoryTags';
import { normalizeMemorySessionId } from '../utils/MemorySessionId';

const storeLogger = getLogger('memory:stores');

/** memory_vectors 表名 */
const MEMORY_VECTORS_TABLE = 'memory_vectors';

/** 批量写入的可观测状态（GitHub #94） */
export interface MemoryStoreFlushState {
  /** 仍在等待写盘的条数（含失败后保留待重试的条目） */
  pendingCount: number;
  /** 是否已调度重试 */
  retryScheduled: boolean;
  /** 连续重试轮次（成功后归零） */
  retryAttempt: number;
  /** 最近一次批量写入失败摘要；全部成功后为 null */
  lastFailure: {
    at: string;
    ids: string[];
    message: string;
  } | null;
}

/**
 * 验证记忆ID安全性
 * 防御路径注入攻击：拒绝路径遍历、路径分隔符、Windows驱动根、null字节
 * @param id 记忆ID
 * @throws AppError 如果不安全
 */
export function validateMemoryId(id: string): void {
  if (id.includes('..')) {
    storeLogger.warn('Path traversal detected in memoryId', { id });
    throw new AppError(
      'Invalid memory ID: path traversal detected',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_PATH_TRAVERSAL',
      { id }
    );
  }

  if (id.includes('/') || id.includes('\\')) {
    storeLogger.warn('Path separator detected in memoryId', { id });
    throw new AppError(
      'Invalid memory ID: contains path separator',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_ID_SEPARATOR',
      { id }
    );
  }

  if (/^[A-Za-z]:/.test(id)) {
    storeLogger.warn('Drive root detected in memoryId', { id });
    throw new AppError(
      'Invalid memory ID: contains drive root',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_ID_DRIVE_ROOT',
      { id }
    );
  }

  if (id.includes('\0')) {
    storeLogger.warn('Null byte detected in memoryId', { id });
    throw new AppError(
      'Invalid memory ID: contains null byte',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_ID_NULL_BYTE',
      { id }
    );
  }
}

/**
 * 验证 sessionId 安全性（GitHub #92：按会话分目录的路径段）。
 * 仅在提供非空值时调用；空串保持既有 global/ 语义。
 * 拒绝 `..`、路径分隔符、Windows 盘符根、空字节与单独的 `.`。
 * @throws AppError 如果不安全
 */
export function validateMemorySessionId(sessionId: string): void {
  if (sessionId === '.' || sessionId.includes('..')) {
    storeLogger.warn('Path traversal detected in sessionId', { sessionId });
    throw new AppError(
      'Invalid session ID: path traversal detected',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_SESSION_TRAVERSAL',
      { sessionId }
    );
  }

  if (sessionId.includes('/') || sessionId.includes('\\')) {
    storeLogger.warn('Path separator detected in sessionId', { sessionId });
    throw new AppError(
      'Invalid session ID: contains path separator',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_SESSION_SEPARATOR',
      { sessionId }
    );
  }

  if (/^[A-Za-z]:/.test(sessionId)) {
    storeLogger.warn('Drive root detected in sessionId', { sessionId });
    throw new AppError(
      'Invalid session ID: contains drive root',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_SESSION_DRIVE_ROOT',
      { sessionId }
    );
  }

  if (sessionId.includes('\0')) {
    storeLogger.warn('Null byte detected in sessionId', { sessionId });
    throw new AppError(
      'Invalid session ID: contains null byte',
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_SESSION_NULL_BYTE',
      { sessionId }
    );
  }
}

/**
 * 验证记忆路径安全性（用于文件路径参数）
 * 防御路径注入：拒绝路径遍历和null字节
 * @param input 文件路径
 * @param fieldName 字段名（用于错误信息）
 * @throws AppError 如果不安全
 */
export function validateMemoryPath(
  input: string,
  fieldName: string = 'path'
): void {
  if (input.includes('..')) {
    storeLogger.warn(`Path traversal detected in ${fieldName}`, { input });
    throw new AppError(
      `Invalid ${fieldName}: path traversal detected`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_PATH_TRAVERSAL',
      { fieldName, input }
    );
  }

  if (input.includes('\0')) {
    storeLogger.warn(`Null byte detected in ${fieldName}`, { input });
    throw new AppError(
      `Invalid ${fieldName}: null byte detected`,
      ErrorCategory.PERMISSION,
      ErrorSeverity.HIGH,
      'MEMORY_PATH_NULL_BYTE',
      { fieldName, input }
    );
  }
}

/** 索引行压缩：单行、去掉会破坏 Markdown 链接的方括号 */
function toIndexLine(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/[\[\]]/g, '')
    .trim();
}

/**
 * 记忆存储后端接口
 * 在默认文件存储之外，支持注册替代存储后端（如数据库、向量存储等）
 */
export interface MemoryStoreBackend {
  name: string;
  save(id: string, data: Memory): Promise<void>;
  read(id: string): Promise<Memory | null>;
  delete(id: string): Promise<void>;
  list(): Promise<string[]>;
}

/**
 * 记忆存储接口
 */
export interface MemoryStore {
  // 保存记忆
  saveMemory(memory: Memory): Promise<void>;

  // 读取记忆
  readMemory(id: string): Promise<Memory | null>;

  // 删除记忆
  deleteMemory(id: string): Promise<void>;

  /**
   * 归档记忆（D5-B）：把记忆文件**移动**到 `<memoryDir>/.trash/`（带时间戳避免同名冲突），
   * 而非物理删除 —— 镜像仓内既有先例 `session/storage/FileSystemStorage` 的软删做法，误删可恢复。
   * 同步清理路径/内存缓存与向量索引。
   * @returns 是否确实归档了文件（不存在时 false）
   */
  archiveMemory(id: string): Promise<boolean>;

  // 列出所有记忆
  listMemories(): Promise<string[]>;

  // 确保记忆目录存在
  ensureMemoryDirExists(): Promise<void>;

  // 读取记忆索引
  readMemoryIndex(): Promise<string>;

  /**
   * 更新记忆索引（MEMORY.md）。
   * @param memories 可选的既有快照 —— 传入时不再重新扫盘（供已持有全量列表的维护路径复用）
   */
  updateMemoryIndex(memories?: Memory[]): Promise<void>;

  // 导出记忆为Markdown文件
  exportMemoryAsMarkdown(id: string, exportDir?: string): Promise<string>;

  // 导入Markdown文件为记忆
  importMemoryFromMarkdown(filePath: string): Promise<string>;

  // 获取记忆的Markdown预览
  getMemoryMarkdownPreview(id: string): Promise<string>;

  // 注册替代存储后端
  registerStoreBackend(name: string, backend: MemoryStoreBackend): void;

  // 获取已注册的后端列表
  getRegisteredBackends(): string[];

  // 按来源 ID 查找记忆（用于去重查询和级联清理）
  findBySourceId(sourceId: string): Promise<Memory[]>;

  /** 立即刷写待写批次（显式 flush；与定时刷写互斥） */
  flushBatch(): Promise<void>;

  /** #2265：恢复目录切换后清空所有内存缓存/待写/路径索引 */
  resetForDirectorySwap(): void;
}

/** GitHub #496：解析持久化向量（损坏/非有限数字行返回 null，由调用方跳过） */
function parseStoredVector(value: unknown): number[] | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      return null;
    }
    return parsed as number[];
  } catch {
    return null;
  }
}

/** GitHub #413：严格日期解析（无效/缺失回退 fallback，避免 Invalid Date 落盘抛错） */
function parseDateValue(value: unknown, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function parseOptionalDateValue(value: unknown): Date | undefined {
  if (!value) return undefined;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * 记忆存储实现
 */
export class MemoryStoreImpl implements MemoryStore {
  /**
   * 记忆目录路径
   */
  private memoryDir: string;

  /**
   * 已注册的替代存储后端
   * 对标 OpenClaw plugin-based store backend 架构
   */
  private backends: Map<string, MemoryStoreBackend> = new Map();

  /**
   * LRU 记忆缓存，按访问顺序存储最近使用的记忆
   */
  private memoryCache: Map<string, Memory> = new Map();

  /**
   * 缓存最大条目数
   */
  private readonly MAX_CACHE_SIZE = 100;

  /**
   * 批量写入节流（任务 6）
   * 1 秒窗口内多次 saveMemory 合并为一个 flush 操作
   */
  private pendingBatch: Map<string, Memory> = new Map();
  /** flushBatch 互斥锁（2026-09-02）：定时 flush 与显式 flush 并发原子写竞态修复 */
  private batchFlushing = false;
  /** 在途 flush 的可等待句柄（2026-09-02）：并发 flushBatch 返回同一 Promise，
   *  保证 getAllMemories 等"先 flush 再读盘"的调用方真正等到写完成 */
  private pendingFlush: Promise<void> | null = null;
  private batchTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 文件路径缓存（任务 4：按 session 分目录）
   * 映射 memoryId → 完整文件路径，避免每次 read/delete 都搜索子目录
   */
  private filePathCache: Map<string, string> = new Map();

  /** 缓存文件签名（mtimeMs:size）：跨进程写入后让 LRU 缓存失效（GitHub #159） */
  private cacheFileSignatures: Map<string, string> = new Map();

  /**
   * 因 sessionId/目录变化而失效的旧文件路径（GitHub #92）。
   * 新路径成功落盘后清理，避免 list/read 看到同一 id 的两份副本。
   */
  private staleFilePaths: Map<string, Set<string>> = new Map();

  /** 批量写入失败状态与有界重试（GitHub #94） */
  private lastFlushFailure: MemoryStoreFlushState['lastFailure'] = null;
  private flushRetryAttempt = 0;
  private flushRetryTimer: ReturnType<typeof setTimeout> | null = null;

  /** 向量索引连接（GitHub #102）：每个实例惰性打开一次并复用 */
  private vectorDb: Database | null = null;
  private vectorDbReady: Promise<Database> | null = null;

  /**
   * 原子写入文件（GitHub #94）。
   * 复用 `writeFileAtomic`（每次唯一临时名 + rename），取代旧的固定 `.tmp` 实现：
   * 旧实现在跨实例并发时会互相删除 `.tmp`，且 rename ENOENT 时把"旧目标已存在"
   * 误判为本次写入成功。唯一临时名让 rename 的目标只可能由本次写入消费。
   *
   * 保留既有语义：目标父目录已被并发删除（clear/清理路径移除了会话目录）⇒ 该记忆
   * 无需落盘，静默跳过（避免 flushBatch 报错 + 后续断言误读为丢写）。
   */
  private async atomicWrite(filePath: string, content: string): Promise<void> {
    // GitHub #484：writeFileAtomic 自带 mkdir(parent,{recursive:true})；不再静默跳过父目录缺失
    await writeFileAtomic(filePath, content);
  }

  /**
   * 移除同一 id 因目录变化遗留的旧文件（GitHub #92）。
   * 仅在本次写入是当前最新路径时调用，避免删除已被后续保存取代但尚未落成的新路径。
   */
  private async removeStaleFilePaths(
    id: string,
    currentPath: string
  ): Promise<void> {
    const stale = this.staleFilePaths.get(id);
    if (!stale || stale.size === 0) return;

    const remaining = new Set<string>();
    for (const stalePath of stale) {
      if (resolve(stalePath) === resolve(currentPath)) continue;
      try {
        await fs.unlink(stalePath);
        getMemoryDriftDetector().remove(stalePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          getMemoryDriftDetector().remove(stalePath);
          continue;
        }
        remaining.add(stalePath);
        await handleError(err, {
          module: 'memory:stores',
          action: 'removeStaleFile',
          context: { id, stalePath },
        });
        storeLogger.warn('清理旧路径记忆文件失败', {
          id,
          stalePath,
          error: err,
        });
      }
    }
    if (remaining.size > 0) this.staleFilePaths.set(id, remaining);
    else this.staleFilePaths.delete(id);
  }

  /**
   * 构建记忆 frontmatter（唯一事实源：落盘与导出共用，GitHub #95）。
   */
  private buildMemoryFrontmatter(memory: Memory): Record<string, unknown> {
    const frontmatter: Record<string, unknown> = {};

    if (memory.id !== undefined) frontmatter.id = memory.id;
    if (memory.metadata.name !== undefined)
      frontmatter.name = memory.metadata.name;
    if (memory.metadata.description !== undefined)
      frontmatter.description = memory.metadata.description;
    if (memory.metadata.type !== undefined)
      frontmatter.type = memory.metadata.type;
    frontmatter.createdAt =
      memory.metadata.createdAt?.toISOString() ?? new Date().toISOString();
    // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：**顶层 `updatedAt` 才是
    // 唯一事实源** —— `updateMemory` 只刷新顶层字段；旧实现取 `metadata.updatedAt`
    // ⇒ 会话记忆的 frontmatter 时间永远冻结在创建时刻（索引"更新时间降序"失效）。
    // 兼容旧对象：顶层缺失时再退回 metadata。
    frontmatter.updatedAt =
      memory.updatedAt?.toISOString() ??
      memory.metadata.updatedAt?.toISOString() ??
      new Date().toISOString();
    if (memory.metadata.tags && memory.metadata.tags.length > 0)
      frontmatter.tags = memory.metadata.tags;
    if (memory.metadata.priority !== undefined)
      frontmatter.priority = memory.metadata.priority;
    if (memory.metadata.importance !== undefined)
      frontmatter.importance = memory.metadata.importance;
    if (
      memory.metadata.expiresAt &&
      Number.isFinite(memory.metadata.expiresAt.getTime())
    )
      frontmatter.expiresAt = memory.metadata.expiresAt.toISOString();
    if (memory.metadata.author) frontmatter.author = memory.metadata.author;
    if (memory.metadata.source) frontmatter.source = memory.metadata.source;
    if (memory.metadata.sessionId)
      frontmatter.sessionId = memory.metadata.sessionId;
    // GitHub #95：固定/访问级别/加密状态此前未落盘 ⇒ 重启后丢失
    if (memory.metadata.isPinned !== undefined)
      frontmatter.isPinned = memory.metadata.isPinned;
    if (memory.metadata.accessLevel !== undefined)
      frontmatter.accessLevel = memory.metadata.accessLevel;
    if (memory.metadata.encrypted !== undefined)
      frontmatter.encrypted = memory.metadata.encrypted;

    // 新字段: 梦境追踪
    if (memory.metadata.schemaVersion !== undefined)
      frontmatter.schemaVersion = memory.metadata.schemaVersion;
    if (memory.metadata.dreamProcessedAt !== undefined)
      frontmatter.dreamProcessedAt = memory.metadata.dreamProcessedAt;
    if (memory.metadata.dreamSource)
      frontmatter.dreamSource = memory.metadata.dreamSource;
    if (memory.metadata.dreamRefined !== undefined)
      frontmatter.dreamRefined = memory.metadata.dreamRefined;
    if (memory.metadata.deprecatedBy)
      frontmatter.deprecatedBy = memory.metadata.deprecatedBy;
    if (memory.metadata.deprecatedAt !== undefined)
      frontmatter.deprecatedAt = memory.metadata.deprecatedAt;
    if (memory.metadata.supersedes)
      frontmatter.supersedes = memory.metadata.supersedes;
    // P2-1 Validate（2026-11-25）：证据确认时间（缺省 = 从未验证）
    if (memory.metadata.verifiedAt)
      frontmatter.verifiedAt = memory.metadata.verifiedAt.toISOString();
    // P0-2-4（2026-11-25）：召回次数（缺省 = 0）
    if (memory.metadata.accessCount !== undefined)
      frontmatter.accessCount = memory.metadata.accessCount;
    // P2-2（2026-11-25）：规则笔记（testedAt 转 ISO，保证 frontmatter 往返）
    if (memory.metadata.ruleNote) {
      const { testedAt, ...rest } = memory.metadata.ruleNote;
      frontmatter.ruleNote = {
        ...rest,
        ...(testedAt ? { testedAt: testedAt.toISOString() } : {}),
      };
    }
    return frontmatter;
  }

  /** #2265：恢复目录切换后清空全部内存缓存与待写队列，避免旧数据写回 */
  resetForDirectorySwap(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.flushRetryTimer) {
      clearTimeout(this.flushRetryTimer);
      this.flushRetryTimer = null;
    }
    this.pendingBatch.clear();
    this.memoryCache.clear();
    this.filePathCache.clear();
    this.cacheFileSignatures.clear();
    this.staleFilePaths.clear();
    this.lastFlushFailure = null;
    this.flushRetryAttempt = 0;
  }

  /**
   * 批量刷新：将 pendingBatch 中的记忆全部写入磁盘
   */
  async flushBatch(): Promise<void> {
    // 互斥 + 循环兜底（2026-09-02）：定时 scheduleFlush 与显式 flushBatch（getAllMemories）
    // 并发会对同一 memory id 执行 atomicWrite(tmp+rename) → tmp 已被先行 rename → ENOENT 丢写。
    // 可等待语义（2026-09-02 加固）：进行中时返回同一在途 Promise——显式 flush 调用方
    // （getAllMemories）必须"等完"再读盘，否则读到旧文件（间歇少条，SessionSummaryAdapter
    // 用例 flaky 实证）；do-while 保证 flush 期间新入队的不丢。
    if (this.batchFlushing && this.pendingFlush) return this.pendingFlush;
    this.batchFlushing = true;
    const flushTask = (async () => {
      try {
        // GitHub #94：失败项保留到本轮结束再合并回 pendingBatch（同轮不重复处理，避免死循环）
        const failed = new Map<string, Memory>();
        const succeeded = new Set<string>();
        let failureMessage: string | null = null;

        do {
          if (this.pendingBatch.size === 0) break;

          const batch = new Map(this.pendingBatch);
          this.pendingBatch.clear();

          if (this.batchTimer) {
            clearTimeout(this.batchTimer);
            this.batchTimer = null;
          }

          for (const [id, memory] of batch) {
            try {
              const validatedContent = this.validateMarkdownContent(
                memory.content
              );
              // 修复（预存错误 #57-1）：gray-matter stringify 对字符串首参会先 parse（index.js L161），
              // content 首行 `---page-break---` 会被误判为 frontmatter language → engine 未注册抛错。
              // 传对象 `{ content }` 绕过 parse 副作用，正文原样保留。
              const content = matter.stringify(
                { content: validatedContent },
                this.buildMemoryFrontmatter(memory)
              );
              // 任务 4：按 session 分目录，使用 sessionId 确定目标路径
              const filePath = this.getMemoryFilePath(
                id,
                memory.metadata.sessionId
              );
              await this.atomicWrite(filePath, content);

              succeeded.add(id);
              // #2065：写盘后清掉签名，避免与外部并发写入竞态时把外部签名绑定到旧缓存
              this.cacheFileSignatures.delete(id);
              // 已落盘且没有更新的待写项 ⇒ 清理因换目录遗留的旧副本
              if (!this.pendingBatch.has(id)) {
                await this.removeStaleFilePaths(id, filePath);
              }

              // P2-7: 写入后重新拍快照，保护文件不被外部意外修改
              try {
                getMemoryDriftDetector().snapshot(filePath);
              } catch (err) {
                await handleError(err, {
                  module: 'memory:stores',
                  action: 'driftSnapshot',
                });
              }
            } catch (error) {
              failed.set(id, memory);
              if (failureMessage === null) {
                failureMessage =
                  error instanceof Error ? error.message : String(error);
              }
              await handleError(error, {
                module: 'memory:stores',
                action: 'flushBatch',
              });
              storeLogger.error(`批量写入失败`, { id, error });
            }
          }
        } while (this.pendingBatch.size > 0);

        // 同 id 后续成功写入 ⇒ 本轮旧的失败记录作废（不覆盖更新内容）
        for (const id of succeeded) failed.delete(id);

        if (failed.size > 0) {
          for (const [id, memory] of failed) {
            if (!this.pendingBatch.has(id)) this.pendingBatch.set(id, memory);
          }
          const failedIds = [...failed.keys()];
          this.lastFlushFailure = {
            at: new Date().toISOString(),
            ids: failedIds,
            message: failureMessage ?? 'unknown error',
          };
          this.flushRetryAttempt += 1;
          storeLogger.warn('批量写入存在失败项，已保留待重试', {
            ids: failedIds,
            retryAttempt: this.flushRetryAttempt,
            message: this.lastFlushFailure.message,
          });
          this.scheduleBatchRetry();
        } else {
          this.lastFlushFailure = null;
          this.flushRetryAttempt = 0;
          this.clearBatchRetryTimer();
        }
      } finally {
        this.batchFlushing = false;
        this.pendingFlush = null;
      }
    })();
    this.pendingFlush = flushTask;
    return flushTask;
  }

  /**
   * 当前批量写入状态（GitHub #94）：失败项保留情况 + 重试调度可观测。
   */
  getFlushState(): MemoryStoreFlushState {
    return {
      pendingCount: this.pendingBatch.size,
      retryScheduled: this.flushRetryTimer !== null,
      retryAttempt: this.flushRetryAttempt,
      lastFailure: this.lastFlushFailure
        ? { ...this.lastFlushFailure, ids: [...this.lastFlushFailure.ids] }
        : null,
    };
  }

  /** 调度批量写失败项的有界退避重试（GitHub #94：失败不丢、不空转） */
  private scheduleBatchRetry(): void {
    if (this.flushRetryTimer) return;
    const exponent = Math.max(0, this.flushRetryAttempt - 1);
    const delay = Math.min(
      MEMORY_BATCH_RETRY_MAX_DELAY_MS,
      MEMORY_BATCH_RETRY_BASE_DELAY_MS * 2 ** exponent
    );
    this.flushRetryTimer = setTimeout(() => {
      this.flushRetryTimer = null;
      this.flushBatch().catch((error) => {
        handleError(error, {
          module: 'memory:stores',
          action: 'batchRetry',
        }).catch(() => {});
        storeLogger.error('批量写重试失败', { error });
      });
    }, delay);
    this.flushRetryTimer.unref?.();
  }

  private clearBatchRetryTimer(): void {
    if (this.flushRetryTimer) {
      clearTimeout(this.flushRetryTimer);
      this.flushRetryTimer = null;
    }
  }

  private scheduleFlush(): void {
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.flushBatch().catch((error) => {
        handleError(error, {
          module: 'memory:stores',
          action: 'scheduleFlush',
        }).catch(() => {});
        storeLogger.error('定时批量刷新失败', { error });
      });
    }, 1000);
    this.batchTimer.unref?.();
  }

  /**
   * 构造函数
   * @param memoryDir 记忆目录路径
   * @param dbPath 数据库路径，默认使用 resolveDbPath()
   */
  constructor(
    memoryDir: string = resolveMemoryDir(),
    private dbPath: string = resolveDbPath()
  ) {
    this.memoryDir = memoryDir;

    // KB-MEM-FLUSH-EXIT（2026-08-29）：saveMemory 仅入 pendingBatch + 1s 延时写，
    // 进程正常退出（SIGINT/SIGTERM/uncaughtException）时若 1s 窗口未到，
    // 内存队列中的记忆会静默丢失。注册退出钩子兜底 flush。
    // 多实例时各注册一个 handler，flushBatch 空队列时直接返回，无副作用。
    // GitHub #102：退出时同时关闭缓存的向量库连接，避免句柄泄漏 / Windows 文件占用。
    registerShutdownHandler(async () => {
      await this.flushBatch();
      await this.close();
    });
  }

  /**
   * 惰性初始化 SQLite 数据库和 memory_vectors 表（GitHub #102）。
   * 每个实例只打开一次连接并复用；建表也只执行一次（并发调用共享同一 Promise）。
   */
  private ensureVectorTable(): Promise<Database> {
    if (!this.vectorDbReady) {
      this.vectorDbReady = this.openVectorDatabase().catch((error) => {
        this.vectorDbReady = null;
        throw error;
      });
    }
    return this.vectorDbReady;
  }

  private async openVectorDatabase(): Promise<Database> {
    const db = new Database(this.dbPath);
    this.vectorDb = db;
    try {
      await this.runDatabaseSql(
        db,
        `CREATE TABLE IF NOT EXISTS ${MEMORY_VECTORS_TABLE} (
          memory_id TEXT PRIMARY KEY,
          vector TEXT NOT NULL,
          model TEXT NOT NULL,
          model_version TEXT DEFAULT '' NOT NULL,
          timestamp TEXT NOT NULL
        )`
      );
    } catch (error) {
      this.vectorDb = null;
      await new Promise<void>((resolve) => db.close(() => resolve()));
      throw error;
    }
    return db;
  }

  /** 以 Promise 包装单条 SQL，保证异步/同步错误都不会被静默忽略 */
  private runDatabaseSql(
    db: Database,
    sql: string,
    params: unknown[] = []
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      db.run(sql, params, (err: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * 关闭缓存的向量库连接（幂等）。关闭后再次使用向量能力会重新惰性打开。
   */
  async close(): Promise<void> {
    const ready = this.vectorDbReady;
    this.vectorDbReady = null;
    if (ready) {
      try {
        await ready;
      } catch {
        // 打开失败路径已自行关闭连接
      }
    }
    const db = this.vectorDb;
    this.vectorDb = null;
    if (!db) return;
    await new Promise<void>((resolve) => db.close(() => resolve()));
  }

  /**
   * 更新 LRU 缓存访问顺序
   * 将指定键移到 Map 末尾（最近使用位置）
   * @param id 记忆ID
   */
  private touchCache(id: string): void {
    const entry = this.memoryCache.get(id);
    if (entry) {
      this.memoryCache.delete(id);
      this.memoryCache.set(id, entry);
    }
  }

  /**
   * 将记忆写入缓存，如果超出大小则淘汰最久未使用的条目
   * @param id 记忆ID
   * @param memory 记忆对象
   */
  private setCache(id: string, memory: Memory): void {
    if (this.memoryCache.size >= this.MAX_CACHE_SIZE) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.memoryCache.delete(oldestKey);
        this.cacheFileSignatures.delete(oldestKey);
      }
    }
    this.memoryCache.set(id, memory);
  }

  /**
   * 注册替代存储后端
   * @param name 后端名称
   * @param backend 后端实现
   */
  registerStoreBackend(name: string, backend: MemoryStoreBackend): void {
    this.backends.set(name, backend);
  }

  /**
   * 获取已注册的后端列表
   * @returns 后端名称列表
   */
  getRegisteredBackends(): string[] {
    return Array.from(this.backends.keys());
  }

  /**
   * 保存向量索引（全量覆盖）
   * 将整个向量索引写入 SQLite memory_vectors 表
   */
  async saveVectorIndex(
    vectors: Record<
      string,
      {
        vector: number[];
        model: string;
        timestamp: string;
        model_version?: string;
      }
    >
  ): Promise<void> {
    const db = await this.ensureVectorTable();
    // GitHub #102：全量覆盖语义 —— 先清空再写入同一事务；任一步失败都回滚并上抛，
    // 不再静默忽略无回调 db.run 的错误（旧实现失败后会留下半个索引）。
    await this.runDatabaseSql(db, 'BEGIN TRANSACTION');
    try {
      await this.runDatabaseSql(db, `DELETE FROM ${MEMORY_VECTORS_TABLE}`);
      for (const [memoryId, entry] of Object.entries(vectors)) {
        await this.runDatabaseSql(
          db,
          `INSERT OR REPLACE INTO ${MEMORY_VECTORS_TABLE} (memory_id, vector, model, model_version, timestamp)
           VALUES (?, ?, ?, ?, ?)`,
          [
            memoryId,
            JSON.stringify(entry.vector),
            entry.model,
            entry.model_version ?? '',
            entry.timestamp,
          ]
        );
      }
      await this.runDatabaseSql(db, 'COMMIT');
    } catch (error) {
      try {
        await this.runDatabaseSql(db, 'ROLLBACK');
      } catch (rollbackError) {
        await handleError(rollbackError, {
          module: 'memory:stores',
          action: 'saveVectorIndexRollback',
        });
        storeLogger.error('向量索引事务回滚失败', { error: rollbackError });
      }
      await handleError(error, {
        module: 'memory:stores',
        action: 'saveVectorIndex',
      });
      throw error;
    }
    storeLogger.info('向量索引已保存到 SQLite', {
      count: Object.keys(vectors).length,
    });
  }

  /**
   * 加载向量索引
   * 从 SQLite memory_vectors 表读取所有向量
   */
  async loadVectorIndex(): Promise<
    Record<
      string,
      {
        vector: number[];
        model: string;
        timestamp: string;
        model_version?: string;
      }
    >
  > {
    const db = await this.ensureVectorTable();
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      db.all(
        `SELECT memory_id, vector, model, model_version, timestamp FROM ${MEMORY_VECTORS_TABLE}`,
        (err: Error | null, rows?: unknown[]) => {
          if (err) reject(err);
          else resolve(rows || []);
        }
      );
    });

    const result: Record<
      string,
      {
        vector: number[];
        model: string;
        timestamp: string;
        model_version?: string;
      }
    > = {};
    for (const rawRow of rows) {
      const row = rawRow as Record<string, unknown>;
      const vector = parseStoredVector(row.vector);
      if (!vector) {
        storeLogger.warn('跳过损坏的持久化向量行', {
          memoryId: row.memory_id,
        });
        continue;
      }
      result[row.memory_id as string] = {
        vector,
        model: row.model as string,
        model_version: (row.model_version as string) || undefined,
        timestamp: row.timestamp as string,
      };
    }
    return result;
  }

  /**
   * 保存单个记忆的向量
   */
  async saveMemoryVector(
    memoryId: string,
    vector: number[],
    model: string,
    modelVersion?: string
  ): Promise<void> {
    const db = await this.ensureVectorTable();
    await new Promise<void>((resolve, reject) => {
      db.run(
        `INSERT OR REPLACE INTO ${MEMORY_VECTORS_TABLE} (memory_id, vector, model, model_version, timestamp)
         VALUES (?, ?, ?, ?, ?)`,
        memoryId,
        JSON.stringify(vector),
        model,
        modelVersion ?? '',
        new Date().toISOString(),
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /**
   * 获取单个记忆的向量
   */
  async getMemoryVector(memoryId: string): Promise<{
    vector: number[];
    model: string;
    timestamp: string;
    model_version?: string;
  } | null> {
    const db = await this.ensureVectorTable();
    const row = await new Promise<unknown>((resolve, reject) => {
      db.get(
        `SELECT vector, model, model_version, timestamp FROM ${MEMORY_VECTORS_TABLE} WHERE memory_id = ?`,
        memoryId,
        (err: Error | null, row?: unknown) => {
          if (err) reject(err);
          else resolve(row);
        }
      );
    });
    if (!row) return null;
    const r = row as Record<string, unknown>;
    const vector = parseStoredVector(r.vector);
    if (!vector) {
      storeLogger.warn('读取到损坏的持久化向量行，已忽略', { memoryId });
      return null;
    }
    return {
      vector,
      model: r.model as string,
      model_version: (r.model_version as string) || undefined,
      timestamp: r.timestamp as string,
    };
  }

  /**
   * 删除单个记忆的向量
   */
  async deleteMemoryVector(memoryId: string): Promise<void> {
    const db = await this.ensureVectorTable();
    await new Promise<void>((resolve, reject) => {
      db.run(
        `DELETE FROM ${MEMORY_VECTORS_TABLE} WHERE memory_id = ?`,
        memoryId,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  }

  /**
   * 确保记忆目录存在
   */
  async ensureMemoryDirExists(): Promise<void> {
    ensureDir(this.memoryDir);
    // 任务 4：按 session 分目录，创建 global/ 和 sessions/ 子目录
    ensureDir(join(this.memoryDir, 'global'));
    ensureDir(join(this.memoryDir, 'sessions'));
    // 迁移旧扁平文件（仅首次执行）
    await this.migrateFlatFiles();
  }

  /**
   * 获取记忆文件路径（任务 4：按 session 分目录）
   * GitHub #92：校验 id 与 sessionId，并用 `resolve + relative` 验证最终路径仍在
   * 对应根目录（global/ 或 sessions/）之内 —— 不依赖字符串前缀判断。
   * @param id 记忆ID
   * @param sessionId 会话ID（可选），有值时存入 sessions/{sessionId}/，无值时存入 global/
   */
  private getMemoryFilePath(id: string, sessionId?: string): string {
    validateMemoryId(id);
    if (sessionId !== undefined && sessionId !== '') {
      validateMemorySessionId(sessionId);
    }
    const root = resolve(this.memoryDir);
    const baseDir = sessionId
      ? resolve(root, 'sessions', sessionId)
      : resolve(root, 'global');
    const filePath = resolve(baseDir, `${id}.md`);
    const rootRel = relative(root, filePath);
    const rel = relative(baseDir, filePath);
    if (
      !rootRel ||
      rootRel.startsWith('..') ||
      isAbsolute(rootRel) ||
      !rel ||
      rel.startsWith('..') ||
      isAbsolute(rel)
    ) {
      storeLogger.warn('Memory path escapes storage root', {
        id,
        sessionId,
      });
      throw new AppError(
        'Invalid memory path: escapes storage root',
        ErrorCategory.PERMISSION,
        ErrorSeverity.HIGH,
        'MEMORY_PATH_ESCAPE',
        { id, sessionId }
      );
    }
    return filePath;
  }

  /**
   * 枚举同一 id 在所有合法目录（global/ 与 sessions/<sessionId>/）中的全部文件路径。
   * GitHub #166：旧数据/手工复制可能产生同 id 多副本，读取/删除/归档不能只看第一份。
   */
  private async findAllMemoryPaths(id: string): Promise<string[]> {
    validateMemoryId(id);
    const paths: string[] = [];
    const candidates: string[] = [join(this.memoryDir, 'global', `${id}.md`)];
    try {
      const sessionsDir = join(this.memoryDir, 'sessions');
      const sessionDirs = await fs.readdir(sessionsDir);
      for (const dir of sessionDirs) {
        candidates.push(join(sessionsDir, dir, `${id}.md`));
      }
    } catch {
      // sessions/ 不存在
    }
    for (const candidate of candidates) {
      try {
        await fs.access(candidate, constants.F_OK);
        paths.push(candidate);
      } catch {
        // 不存在则跳过
      }
    }
    return paths;
  }

  /**
   * 查找记忆文件路径（任务4：按session分目录）
   * 多副本时选择 mtime 最新的一份并写入缓存加速。
   */
  private async findMemoryPath(id: string): Promise<string | null> {
    // 优先查缓存（正常单副本场景避免每次 stat/readdir）
    const cached = this.filePathCache.get(id);
    if (cached) {
      try {
        await fs.access(cached, constants.F_OK);
        return cached;
      } catch (err) {
        this.filePathCache.delete(id);
      }
    }

    const paths = await this.findAllMemoryPaths(id);
    if (paths.length === 0) return null;

    let bestPath = paths[0];
    let bestMtime = -Infinity;
    for (const candidate of paths) {
      try {
        const stat = await fs.stat(candidate);
        if (stat.mtimeMs > bestMtime) {
          bestMtime = stat.mtimeMs;
          bestPath = candidate;
        }
      } catch {
        // stat 失败则跳过该副本
      }
    }
    this.filePathCache.set(id, bestPath);
    return bestPath;
  }

  /**
   * 迁移旧扁平文件到 global/ 目录（任务 4：向后兼容）
   * 检测 memoryDir 根目录下的 .md 文件，移动到 global/ 子目录
   * 仅执行一次（迁移完成后根目录不再有 .md 文件）
   */
  private async migrateFlatFiles(): Promise<void> {
    const globalDir = join(this.memoryDir, 'global');
    ensureDir(globalDir);

    try {
      const files = await fs.readdir(this.memoryDir);
      const mdFiles = files.filter(
        (f) => f.endsWith('.md') && f !== 'MEMORY.md'
      );

      if (mdFiles.length === 0) return;

      storeLogger.info(
        `迁移 ${mdFiles.length} 个旧扁平记忆文件到 global/ 目录`
      );

      for (const file of mdFiles) {
        const oldPath = join(this.memoryDir, file);
        const newPath = join(globalDir, file);
        try {
          await fs.rename(oldPath, newPath);
        } catch (error) {
          storeLogger.error('迁移记忆文件失败', { file, error });
        }
      }
    } catch (err) {
      // 目录为空或不存在，无需迁移
    }
  }

  /**
   * 获取记忆索引文件路径
   * @returns 记忆索引文件路径
   */
  private getMemoryIndexPath(): string {
    // 任务 4：索引文件存储在 global/ 子目录
    return join(this.memoryDir, 'global', 'MEMORY.md');
  }

  /**
   * 保存记忆
   * 写入磁盘后同步更新 LRU 缓存
   * @param memory 记忆对象
   */
  async saveMemory(memory: Memory): Promise<void> {
    // GitHub #92：先校验 sessionId 并解析/约束目标路径，**再**做任何 ensureDir；
    // 旧实现先按原始 sessionId 建目录，`../` 可在记忆根外建目录后才校验。
    const sessionId = memory.metadata.sessionId;
    const filePath = this.getMemoryFilePath(memory.id, sessionId);

    await this.ensureMemoryDirExists();
    ensureDir(dirname(filePath));

    // GitHub #92：记录因换目录而失效的旧路径（缓存 / 待写 / 磁盘找到的都算），
    // 待新路径成功落盘后由 flushBatch 清理，避免 list/read 看到重复副本。
    const previousCachedPath = this.filePathCache.get(memory.id);
    const foundPaths = await this.findAllMemoryPaths(memory.id);
    for (const previousPath of [previousCachedPath, ...foundPaths]) {
      if (!previousPath) continue;
      if (resolve(previousPath) === resolve(filePath)) continue;
      const staleSet = this.staleFilePaths.get(memory.id) ?? new Set<string>();
      staleSet.add(previousPath);
      this.staleFilePaths.set(memory.id, staleSet);
    }

    this.filePathCache.set(memory.id, filePath);

    // 加入批量写入队列（1 秒窗口内合并写入）
    this.pendingBatch.set(memory.id, { ...memory });
    this.scheduleFlush();

    // 同步更新 LRU 缓存
    this.setCache(memory.id, memory);
  }

  /**
   * 验证Markdown内容
   * @param content Markdown内容
   * @returns 验证后的内容
   */
  private validateMarkdownContent(content: string): string {
    // 基本验证，确保内容不为空
    if (!content || content.trim() === '') {
      return 'No content provided';
    }

    // 可以添加更多验证逻辑，比如检查Markdown格式是否正确
    return content;
  }

  /**
   * 读取记忆
   * 优先从 LRU 缓存获取，缓存未命中时从磁盘读取并写入缓存
   * @param id 记忆ID
   * @returns 记忆对象或null
   */
  private async fileStatSignature(filePath: string): Promise<string | null> {
    try {
      const st = await fs.stat(filePath, { bigint: true });
      return `${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
    } catch {
      return null;
    }
  }

  private async updateCacheFileSignature(
    id: string,
    filePath: string
  ): Promise<void> {
    const signature = await this.fileStatSignature(filePath);
    if (signature) this.cacheFileSignatures.set(id, signature);
    else this.cacheFileSignatures.delete(id);
  }

  async readMemory(id: string): Promise<Memory | null> {
    // 在与在途 flush 并发时先等其落定：否则批次已出队、文件尚未写完的窗口
    // 会让缓存签名失效后误判“记忆不存在”（GitHub #159 缓存校验引入的竞态）。
    if (this.pendingFlush) {
      await this.settleInflightFlush();
    }
    // 待刷新批次优先于缓存/磁盘（本进程最新写入）
    const pending = this.pendingBatch.get(id);
    if (pending) {
      this.setCache(id, pending);
      return pending;
    }

    // 优先从缓存读取；命中前校验文件签名，跨进程写入后缓存失效（GitHub #159）
    const cached = this.memoryCache.get(id);
    if (cached) {
      const cachedPath = this.filePathCache.get(id);
      if (cachedPath) {
        const signature = await this.fileStatSignature(cachedPath);
        if (signature && this.cacheFileSignatures.get(id) === signature) {
          this.touchCache(id);
          return cached;
        }
      }
      this.memoryCache.delete(id);
      this.cacheFileSignatures.delete(id);
    }

    // 任务 4：按 session 分目录查找文件
    const filePath = await this.findMemoryPath(id);
    if (!filePath) return null;

    // P2-7: 读取前检查外部漂移，漂移则自动恢复原始内容
    try {
      getMemoryDriftDetector().check(filePath);
    } catch (err) {
      await handleError(err, { module: 'memory:stores', action: 'driftCheck' });
    }

    try {
      // 检查文件是否存在
      await fs.access(filePath, constants.F_OK);

      // GitHub #874：读前/读后签名对比，避免读-写竞态缓存陈旧内容却记录新签名
      const beforeSig = await this.fileStatSignature(filePath);
      // 读取文件内容
      const content = await fs.readFile(filePath, 'utf-8');

      // 解析frontmatter
      const { data, content: memoryContent } = matter(content);

      // GitHub #293：旧/手工记忆文件可能缺 id 或时间戳，回退为路径 id 与合法 Date
      const now = new Date();
      const createdAt = parseDateValue(data.createdAt, now);
      const updatedAt = parseDateValue(data.updatedAt, createdAt);
      // GitHub #403：返回 id 固定为路径主键（写回时自愈不一致的 frontmatter id）
      const memoryId = id;

      // 构建记忆对象
      const memory: Memory = {
        id: memoryId,
        content: memoryContent.trim(),
        metadata: createMemoryMetadata({
          name: data.name,
          description: data.description,
          type: data.type,
          createdAt,
          updatedAt,
          tags: normalizeMemoryTags(data.tags),
          priority: data.priority,
          importance: data.importance,
          // GitHub #679：可选非法日期置 undefined（避免 Invalid Date 绕过过期/序列化异常）
          expiresAt: parseOptionalDateValue(data.expiresAt),
          author: data.author,
          source: data.source,
          sessionId: normalizeMemorySessionId(data.sessionId),
          isPinned: data.isPinned,
          accessLevel: data.accessLevel,
          encrypted: data.encrypted,
          schemaVersion: data.schemaVersion ?? 1,
          dreamProcessedAt: data.dreamProcessedAt ?? null,
          dreamSource: data.dreamSource,
          dreamRefined: data.dreamRefined ?? false,
          deprecatedBy: data.deprecatedBy,
          deprecatedAt: data.deprecatedAt,
          supersedes: data.supersedes,
          verifiedAt: parseOptionalDateValue(data.verifiedAt),
          accessCount: data.accessCount,
          ruleNote: normalizeRuleNote(
            data.ruleNote,
            data.ruleNote && typeof data.ruleNote === 'object'
              ? parseOptionalDateValue(
                  (data.ruleNote as { testedAt?: unknown }).testedAt
                )
              : undefined
          ),
        }),
        createdAt,
        updatedAt,
      };

      // 写入缓存 + 记录文件签名（跨进程变更检测基线）
      this.setCache(id, memory);
      const afterSig = await this.fileStatSignature(filePath);
      if (beforeSig && afterSig && beforeSig === afterSig) {
        this.cacheFileSignatures.set(id, afterSig);
      } else {
        this.cacheFileSignatures.delete(id);
      }

      return memory;
    } catch (error) {
      storeLogger.error(`记忆文件损坏或无法读取，已跳过`, {
        id,
        filePath,
        error,
      });
      return null;
    }
  }

  /**
   * 归档记忆（D5-B）：移动到 `<memoryDir>/.trash/<id>-<时间戳>.md`，不物理删除。
   *
   * 与 `deleteMemory` 的差异**仅**在"保留文件"：缓存清理与向量索引删除一致
   * （故此处照搬同一组收尾动作，避免改动既有 delete 热路径）。
   */
  async archiveMemory(id: string): Promise<boolean> {
    validateMemoryId(id);
    // 2026-11-19（FLAKE-2）：同 `deleteMemory` —— 先把待写项移出并等在途批次落盘；
    // 否则 `findMemoryPath` 可能查无文件（误返回 false），而稍后 flush 又把文件写回。
    this.pendingBatch.delete(id);
    await this.settleInflightFlush();
    this.pendingBatch.delete(id);

    const paths = await this.findAllMemoryPaths(id);
    if (paths.length === 0) return false;

    const trashDir = join(this.memoryDir, '.trash');
    await fs.mkdir(trashDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const moved: Array<{ from: string; to: string }> = [];
    try {
      // #2133：记录已移动副本，任一 rename 失败回滚，避免半归档状态
      for (let i = 0; i < paths.length; i++) {
        const suffix = i === 0 ? '' : `-${i}`;
        const target = join(trashDir, `${id}-${stamp}${suffix}.md`);
        await fs.rename(paths[i], target);
        moved.push({ from: paths[i], to: target });
      }
    } catch (err) {
      for (const item of moved.reverse()) {
        try {
          await fs.rename(item.to, item.from);
        } catch (rollbackErr) {
          storeLogger.warn('归档失败回滚副本 rename 失败', {
            from: item.to,
            to: item.from,
            error:
              rollbackErr instanceof Error
                ? rollbackErr.message
                : String(rollbackErr),
          });
        }
      }
      throw err;
    }
    for (const item of moved) {
      getMemoryDriftDetector().remove(item.from);
    }

    // 与 deleteMemory 相同的收尾：缓存 + 向量
    this.filePathCache.delete(id);
    this.memoryCache.delete(id);
    this.cacheFileSignatures.delete(id);
    await this.deleteMemoryVector(id);
    return true;
  }

  /**
   * 等待在途批量写落盘（无在途 ⇒ 立即返回）。
   *
   * 2026-11-19（FLAKE-2）：`flushBatch` 在写盘**之前**就把批次从 `pendingBatch` 移出，
   * 因此与之并发的 `deleteMemory` / `archiveMemory` 即使先 `pendingBatch.delete(id)`，
   * 也拦不住那一批的后续 `atomicWrite` ⇒ 文件被写回 ⇒「删除后读回非 null」
   * （macOS CI #2148 实证；探针可稳定复现）。删除/归档前先等它落盘再动文件。
   */
  private async settleInflightFlush(): Promise<void> {
    const inflight = this.pendingFlush;
    if (!inflight) return;
    try {
      await inflight;
    } catch (error) {
      // flush 的逐条失败已在其内部记录；此处仅为"等完"，不能让它反噬删除语义
      storeLogger.warn('删除/归档前等待在途批量写失败，继续后续文件操作', {
        error,
      });
    }
  }

  /**
   * 删除记忆
   * 删除磁盘文件后同步清理 LRU 缓存
   * @param id 记忆ID
   */
  async deleteMemory(id: string): Promise<void> {
    validateMemoryId(id);
    // 从批量写入队列中移除
    this.pendingBatch.delete(id);
    // 2026-11-19（FLAKE-2）：在途批次已出队，须等它写完再 unlink，否则被写回
    await this.settleInflightFlush();
    // 在途批次可能因写失败把条目放回队列（GitHub #94），再次移除避免稍后重试写回
    this.pendingBatch.delete(id);

    // 任务 4：清除该 id 在 global/ 与 sessions/*/ 的全部副本
    const targets = new Set<string>(await this.findAllMemoryPaths(id));
    for (const stalePath of this.staleFilePaths.get(id) ?? []) {
      targets.add(stalePath);
    }

    // GitHub #94：只吞 ENOENT；其它 unlink 失败必须上抛，且此时不得清缓存/向量
    // （否则内存态显示已删除、磁盘仍留文件，读回又出现）。
    for (const target of targets) {
      try {
        await fs.unlink(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      getMemoryDriftDetector().remove(target);
    }
    this.staleFilePaths.delete(id);

    // 清理缓存
    this.filePathCache.delete(id);
    this.memoryCache.delete(id);
    this.cacheFileSignatures.delete(id);

    // 删除向量索引
    await this.deleteMemoryVector(id);
  }

  /**
   * 列出所有记忆（任务4：扫描 global/ 和 sessions/ 子目录）
   * @returns 记忆ID列表
   */
  async listMemories(): Promise<string[]> {
    await this.ensureMemoryDirExists();

    const memoryIds = new Set<string>();

    try {
      // 扫描 global/ 目录
      const globalDir = join(this.memoryDir, 'global');
      const globalFiles = await fs.readdir(globalDir);
      for (const file of globalFiles) {
        if (file.endsWith('.md') && file !== 'MEMORY.md') {
          memoryIds.add(file.slice(0, -3));
        }
      }
    } catch (err) {
      // #2197：仅 ENOENT 视为目录为空，其他读取错误上抛
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    try {
      // 扫描 sessions/*/ 子目录
      const sessionsDir = join(this.memoryDir, 'sessions');
      const sessionDirs = await fs.readdir(sessionsDir);
      for (const dir of sessionDirs) {
        const dirPath = join(sessionsDir, dir);
        try {
          const stat = await fs.stat(dirPath);
          if (stat.isDirectory()) {
            const files = await fs.readdir(dirPath);
            for (const file of files) {
              if (file.endsWith('.md') && file !== 'MEMORY.md') {
                memoryIds.add(file.slice(0, -3));
              }
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            storeLogger.warn('读取会话记忆子目录失败', {
              dirPath,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }
      }
    } catch (err) {
      // #2197：仅 sessions/ 不存在（ENOENT）时忽略
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    return [...memoryIds];
  }

  /**
   * 读取记忆索引
   * @returns 记忆索引内容
   */
  async readMemoryIndex(): Promise<string> {
    const indexPath = this.getMemoryIndexPath();

    try {
      // 检查文件是否存在
      await fs.access(indexPath, constants.F_OK);

      // 读取文件内容
      return await fs.readFile(indexPath, 'utf-8');
    } catch (error) {
      // #2221：仅 ENOENT 视为无索引，其他权限/IO 错误记录并上抛
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return '';
      }
      storeLogger.warn('读取记忆索引失败', {
        path: indexPath,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * 更新记忆索引
   */
  async updateMemoryIndex(snapshot?: Memory[]): Promise<void> {
    await this.ensureMemoryDirExists();

    // 维护路径可传既有快照（避免重复扫盘）；否则自行读取全量
    const memories: Memory[] = snapshot ? [...snapshot] : [];
    if (!snapshot) {
      const memoryIds = await this.listMemories();
      for (const id of memoryIds) {
        const memory = await this.readMemory(id);
        if (memory) memories.push(memory);
      }
    }

    const now = Date.now();
    // P2-1 Promote-lite（2026-11-25）：注入层只读头部约 200 行 ⇒
    // ① 已过期但尚未清理的条目不进索引（索引只描述"仍有效"的记忆）；
    // ② 顺序 = 置顶 → importance 降序 → accessCount 降序 → verifiedAt 降序 → updatedAt 降序，
    //    让高价值（越常被召回/越被证据确认）条目优先进入注入窗口。
    const active = memories.filter(
      (m) =>
        !m.metadata.deprecatedBy &&
        (!m.metadata.expiresAt ||
          new Date(m.metadata.expiresAt).getTime() > now)
    );
    active.sort((a, b) => {
      const pinnedDiff =
        Number(b.metadata.isPinned ?? false) -
        Number(a.metadata.isPinned ?? false);
      if (pinnedDiff !== 0) return pinnedDiff;
      const importanceDiff =
        (b.metadata.importance ?? 0.5) - (a.metadata.importance ?? 0.5);
      if (importanceDiff !== 0) return importanceDiff;
      // P0-2-4（2026-11-25）：被召回更多的条目优先（缺省 0）
      const accessDiff =
        (b.metadata.accessCount ?? 0) - (a.metadata.accessCount ?? 0);
      if (accessDiff !== 0) return accessDiff;
      // P2-1 Validate 的产物：被证据确认过的条目优先（未验证 ⇒ 0）
      const verifiedDiff =
        (b.metadata.verifiedAt?.getTime() ?? 0) -
        (a.metadata.verifiedAt?.getTime() ?? 0);
      if (verifiedDiff !== 0) return verifiedDiff;
      return b.updatedAt.getTime() - a.updatedAt.getTime();
    });

    // P0-1（2026-11-25）：改为**紧凑索引**（每条一行）。原实现每条记忆占 8+ 行，
    // 200 行上限只能装下约 25 条；而注入层（`buildMemoryIndexSection`）读的正是本文件。
    const lines = [
      '# Memory Index',
      '',
      '> 自动生成，勿手改。每行 `- [标题](文件.md) — 一行钩子`；注入层只载入头部约 200 行。',
      '> 排序：置顶 → 重要度降序 → 召回次数降序 → 证据确认 → 更新时间降序；已过期条目不上榜。',
      '',
      `共 ${active.length} 条。`,
    ];
    for (const memory of active) {
      const title = toIndexLine(memory.metadata.name || memory.id);
      const hook = toIndexLine(
        memory.metadata.description || memory.content || ''
      ).slice(0, 120);
      const freshness = formatMemoryFreshnessTag(
        {
          verifiedAt: memory.metadata.verifiedAt,
          updatedAt: memory.metadata.updatedAt ?? memory.updatedAt,
        },
        now
      );
      lines.push(
        `- [${title}](${memory.id}.md)${hook ? ` — ${hook}` : ''} ${freshness}`
      );
    }

    // 原子写：注入层每轮都读该文件，避免截断时读到半份索引
    await this.atomicWrite(this.getMemoryIndexPath(), lines.join('\n') + '\n');
  }

  /**
   * 导出记忆为Markdown文件
   * @param id 记忆ID
   * @param exportDir 导出目录
   * @returns 导出文件路径
   */
  async exportMemoryAsMarkdown(
    id: string,
    exportDir: string = './exports'
  ): Promise<string> {
    validateMemoryId(id);
    validateMemoryPath(exportDir, 'exportDir');

    const memory = await this.readMemory(id);
    if (!memory) {
      throw new AppError(
        `Memory with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // 确保导出目录存在
    ensureDir(exportDir);

    // 生成导出文件路径
    const exportPath = join(exportDir, `${memory.id}.md`);

    // 构建frontmatter元数据（GitHub #95：与落盘共用同一构建器，保留全部元数据字段）
    const frontmatter = this.buildMemoryFrontmatter(memory);

    // 修复（预存错误 #57-1）：传对象绕过 gray-matter stringify 的字符串 parse 副作用
    const content = matter.stringify({ content: memory.content }, frontmatter);

    // 写入导出文件（GitHub #910：原子写避免失败截断已有导出）
    await writeFileAtomic(exportPath, content);

    return exportPath;
  }

  /**
   * 导入Markdown文件为记忆
   * @param filePath Markdown文件路径
   * @returns 创建的记忆ID
   */
  async importMemoryFromMarkdown(filePath: string): Promise<string> {
    validateMemoryPath(filePath, 'filePath');

    try {
      // 读取文件内容
      const content = await fs.readFile(filePath, 'utf-8');

      // 解析frontmatter
      const { data, content: memoryContent } = matter(content);

      // 生成新的记忆ID（仅接受非空字符串 id，GitHub #763）
      const declaredId = typeof data.id === 'string' ? data.id.trim() : '';
      const id = declaredId || `memory_${Date.now()}_${randomIdSuffix(9)}`;
      // GitHub #413：非法日期回退有效 Date（避免异步 flush 时 toISOString 抛错）
      const now = new Date();
      const createdAt = parseDateValue(data.createdAt, now);
      const updatedAt = parseDateValue(data.updatedAt, createdAt);
      const expiresAt = parseOptionalDateValue(data.expiresAt);
      const verifiedAt = parseOptionalDateValue(data.verifiedAt);
      const ruleTestedAt =
        data.ruleNote &&
        typeof data.ruleNote === 'object' &&
        !Array.isArray(data.ruleNote)
          ? parseOptionalDateValue(data.ruleNote.testedAt)
          : undefined;

      // 构建记忆对象
      const memory: Memory = {
        id,
        content: memoryContent.trim(),
        metadata: createMemoryMetadata({
          name: data.name || 'Imported Memory',
          description: data.description,
          type: data.type || 'reference',
          createdAt,
          updatedAt,
          tags: normalizeMemoryTags(data.tags),
          priority: data.priority,
          importance: data.importance,
          expiresAt,
          author: data.author,
          source: data.source,
          sessionId: normalizeMemorySessionId(data.sessionId),
          isPinned: data.isPinned,
          accessLevel: data.accessLevel,
          encrypted: data.encrypted,
          schemaVersion: data.schemaVersion,
          dreamProcessedAt: data.dreamProcessedAt,
          dreamSource: data.dreamSource,
          dreamRefined: data.dreamRefined,
          deprecatedBy: data.deprecatedBy,
          deprecatedAt: data.deprecatedAt,
          supersedes: data.supersedes,
          verifiedAt,
          accessCount: data.accessCount,
          ruleNote: normalizeRuleNote(data.ruleNote, ruleTestedAt),
        }),
        createdAt,
        updatedAt,
      };

      // 保存记忆（导入前同样 fail-closed 扫描密钥，GitHub #160）
      assertMemoryContentHasNoSecrets({
        content: memory.content,
        name: memory.metadata.name,
        description: memory.metadata.description,
        tags: memory.metadata.tags,
      });
      await this.saveMemory(memory);

      return id;
    } catch (error) {
      // GitHub #348：保留密钥拒收等策略性 AppError 错误码，避免被包装成通用 1000
      if (
        error instanceof AppError &&
        error.code === 'MEMORY_SECRET_REJECTED'
      ) {
        throw error;
      }
      throw new AppError(
        `Failed to import memory from Markdown: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
  }

  /**
   * 获取记忆的Markdown预览
   * @param id 记忆ID
   * @returns Markdown预览内容
   */
  async getMemoryMarkdownPreview(id: string): Promise<string> {
    const memory = await this.readMemory(id);
    if (!memory) {
      throw new AppError(
        `Memory with id ${id} not found`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // 构建预览内容
    let preview = `# ${memory.metadata.name}\n\n`;
    preview += `**Type**: ${memory.metadata.type || 'unknown'}\n`;
    preview += `**Updated**: ${memory.updatedAt.toISOString()}\n\n`;

    if (memory.metadata.description) {
      preview += `## Description\n${memory.metadata.description}\n\n`;
    }

    preview += `## Content\n${memory.content}\n`;

    return preview;
  }

  /**
   * 按来源 ID 查找记忆
   * 扫描所有记忆，检查 dreamSource.ids 或 sessionId 是否匹配
   * @param sourceId 来源 ID（sessionId 或知识文件路径）
   * @returns 匹配的记忆列表
   */
  async findBySourceId(sourceId: string): Promise<Memory[]> {
    const allIds = await this.listMemories();
    const results: Memory[] = [];

    for (const id of allIds) {
      const memory = await this.readMemory(id);
      if (!memory) continue;

      // 检查 dreamSource.ids
      if (memory.metadata.dreamSource?.ids?.includes(sourceId)) {
        results.push(memory);
        continue;
      }

      // 检查 sessionId
      if (memory.metadata.sessionId === sourceId) {
        results.push(memory);
        continue;
      }
    }

    return results;
  }
}
