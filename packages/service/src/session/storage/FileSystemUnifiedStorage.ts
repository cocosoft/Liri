import fs from 'fs/promises';
import {
  constants as fsConstants,
  Dirent,
  existsSync,
  readdirSync,
  statSync,
} from 'fs';
import path from 'path';

import { StorageType } from './UnifiedStorage';
import type {
  UnifiedSessionStorage,
  StorageConfig,
  Transaction,
  UnifiedMessageQueryOptions,
} from './UnifiedStorage.js';
// 路径函数直连 paths 子模块（避免拉入 @modules/core 大 barrel 造成循环 import TDZ）
import {
  resolveSessionsDir,
  resolveLegacySessionsDir,
  resolveLegacySessionPartitionRoots,
} from '@openliri/infra/environment';
import type {
  UnifiedSession,
  SessionFilter,
  SessionStats,
} from '../types/UnifiedSession.js';
import { SessionStatus } from '../types/UnifiedSession.js';
import type { UnifiedMessage } from '../types/UnifiedMessage.js';
import { AtomicWriter } from '../persistence/AtomicWriter.js';
import { diffDiskVsMemory } from './messageConsistency.js';
// M8（2026-10-30）：消息投影分片（唯一实现在 `./messageSegments`）
import {
  MESSAGE_SEGMENT_MAX_BYTES,
  MESSAGE_SEGMENT_MAX_LINES,
  MESSAGE_SEGMENT_RE,
  listMessageSegments,
  planMessageSplit,
  segmentFileName,
} from './messageSegments.js';
import { handleError } from '@openliri/infra/error';
import { CacheService } from '@openliri/infra/cache/CacheService';
// P1-5（2026-11-05）：用户面计数口径（单一事实源在 infra；与运行时读接口共用）
import { computeConversationCounts } from '@openliri/infra/utils/sessionCounts';

import { getLogger, getMemoryPressureMonitor } from '@openliri/infra/monitoring';
import { configManager } from '@openliri/infra/config';
import { enterPhase, exitPhase } from '@openliri/infra/diagnostics';
import { renameToTrashWithRetry } from './trashRename';
const logger = getLogger('session:storage:FileSystemUnifiedStorage');

/**
 * 清理**单个分区根**下 `.trash` 中超过 TTL 的条目（物理删除）。
 *
 * 2026-09-26：从 `purgeExpiredTrash()` 抽出 —— ① 使"逐分区清理"成为可组合的循环；
 * ② **导出供离线断言**（真实 fs 行为，无需网络/Docker），对齐本仓"抽出来就能断言"的做法。
 *
 * @returns 实际物理删除的条目数（`.trash` 不存在/不可读 ⇒ 0，**不抛错**）
 */
export async function purgeExpiredTrashUnder(
  partitionRoot: string,
  ttlMs: number,
  nowMs: number = Date.now()
): Promise<number> {
  const trashRoot = path.join(partitionRoot, '.trash');
  let entries: Dirent[];
  try {
    entries = await fs.readdir(trashRoot, { withFileTypes: true });
  } catch {
    // @ignore-catch 分区没有 .trash（或不可读）⇒ 无可清理，属正常路径
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(trashRoot, entry.name);
    try {
      const stat = await fs.stat(fullPath);
      if (nowMs - stat.mtimeMs > ttlMs) {
        await fs.rm(fullPath, { recursive: true, force: true });
        removed += 1;
        logger.info('清理过期 .trash 项', {
          path: fullPath,
          ageDays: Number(((nowMs - stat.mtimeMs) / 86400000).toFixed(1)),
        });
      }
    } catch (err) {
      // @ignore-catch 单条清理失败不应中断整个分区的清理（下一条继续）
      logger.warn('清理 .trash 项失败，跳过', {
        path: fullPath,
        error: String(err),
      });
    }
  }
  return removed;
}

function matchesFilter(
  session: UnifiedSession,
  filter: SessionFilter
): boolean {
  if (filter.type && session.type !== filter.type) return false;
  if (filter.status && session.status !== filter.status) return false;
  if (filter.agentId && session.agentId !== filter.agentId) return false;
  if (filter.startDate && session.createdAt < filter.startDate) return false;
  if (filter.endDate && session.createdAt > filter.endDate) return false;
  return true;
}

function sessionDir(basePath: string, sessionId: string): string {
  // P0 路径穿越双保险：resolve 后必须仍位于 basePath 内，拒绝 ../ 越界目录
  const base = path.resolve(basePath);
  const dir = path.resolve(base, sessionId);
  if (dir === base || !dir.startsWith(base + path.sep)) {
    throw new Error(`非法 sessionId（路径越界）: ${sessionId}`);
  }
  return dir;
}

function sessionFilePath(basePath: string, sessionId: string): string {
  return path.join(sessionDir(basePath, sessionId), 'session.json');
}

function messagesFilePath(basePath: string, sessionId: string): string {
  return path.join(sessionDir(basePath, sessionId), 'messages.jsonl');
}

/** 分区候选（`partitionRootOf` 的排序输入）：是否有消息载荷 + 元数据新鲜度 */
interface PartitionCandidate {
  root: string;
  hasMessages: boolean;
  metaMtimeMs: number;
}

/**
 * M8（2026-10-30，一致性核查）：消息投影的分片唯一实现在 `./messageSegments`
 * （`planMessageSplit` / `listMessageSegments` / `segmentFileName`）。
 *
 * 布局：旧内容切到 `messages.0001.jsonl`…，**活动尾文件仍是 `messages.jsonl`**
 * ⇒ 写路径只追加尾文件；读侧「分片升序 + 尾文件」拼接后沿用既有的反向去重。
 */

/**
 * 增量写入方案（2026-08-14）：updateMessage 改为 O(1) 追加后，同 id 在
 * messages.jsonl 中可能出现多行（旧行 + 新行）。loadMessages 反向去重
 * （后写覆盖先写）保证取最新值；但文件会随更新次数增长，故每追加
 * APPEND_REWRITE_INTERVAL 次（或累计体积达阈值）执行一次全量重写（compact）
 * 回收重复行。
 * 第 6/7 条改造：compact 已异步化（fire-and-forget 入写队列），阈值可配置
 * （StorageConfig.appendRewriteInterval / appendRewriteBytes）。
 */
const DEFAULT_APPEND_REWRITE_INTERVAL = 100;
const DEFAULT_APPEND_REWRITE_BYTES = 2 * 1024 * 1024;
/**
 * 2026-11-18（真机 `session_mwkthat73b80a6724f`）：**同一 messageId 的重复快照字节预算**。
 *
 * 实测：一次长工具轮里同一条 assistant 消息被整行追加 **7 行 / 4.03 MB**（占该会话
 * `messages.jsonl` 的 88.8%，单行≈338 KB 因其携带 ~1000 个 blocks）。既有触发条件只有
 * 「追加 100 次」或「累计 2 MB」——6×338 KB ≈ **1.94 MB 刚好卡在阈值下**，于是全部保留。
 * 这里按**每条消息**累计重复快照字节，达预算即复用 `enqueueCompact` 折叠为一行。
 * 预算缺省 1 MB，可用 `StorageConfig.duplicateAppendBudgetBytes` 覆盖（测试/调优）。
 */
const DEFAULT_DUPLICATE_APPEND_BUDGET_BYTES = 1024 * 1024;

export class FileSystemUnifiedStorage implements UnifiedSessionStorage {
  private sessions: Map<string, UnifiedSession> = new Map();
  private messages: Map<string, UnifiedMessage[]> = new Map();
  /** P1-7：消息按需加载单飞（并发首访共用同一 Promise，防旧快照覆盖新写入） */
  private messageLoads: Map<string, Promise<void>> = new Map();
  /**
   * H6 修复：per-session 消息数缓存。写路径增量更新、loadMessages 校准，
   * getSessionStats/getSessionMessageCount 读此 Map 零 IO，消除"统计遍历触发热加载
   * + MESSAGE_CACHE_MAX 逐出后命中率恒 0"的 O(会话×消息文件) IO 风暴。
   */
  private messageCounts: Map<string, number> = new Map();
  private config: StorageConfig;
  private basePath: string;
  private writer: AtomicWriter;
  private initialized = false;
  /**
   * per-session 写队列（P0-1/P2-17 修复）：append 与 compact 是分离的 await，
   * 并发调用时同会话的追加与全量重写会在 OS 层竞争（整行丢失/重复）。
   * 同一 session 的全部落盘操作串行化，消除跨 syscall 竞态。
   */
  private writeQueues: Map<string, Promise<void>> = new Map();
  /** 增量追加计数（per-session）：达阈值后触发该会话 compact */
  private appendCounts: Map<string, number> = new Map();
  /** 累计追加行字节估算（per-session，第 7 条）：长消息会话按体积触发 compact */
  private appendBytes: Map<string, number> = new Map();
  /**
   * 单消息重复快照字节（per-session → per-messageId，2026-11-18）。
   * 达 `duplicateAppendBudgetBytes` 即触发一次 compact 并清空该会话记账。
   */
  private duplicateAppendBytes: Map<string, Map<string, number>> = new Map();
  /**
   * 已删除会话集合（BUG-I 修复 2026-08-26）：软删除（rename 到 .trash）后，
   * 活跃流的协作式 abort 可能仍在落盘——persistMessageAppend 的 mkdir recursive
   * 会在 .trash 外重建目录，导致会话"幽灵复活"。删除后拦截该会话后续落盘。
   */
  private deletedSessionIds: Set<string> = new Set();
  /** P0'（2026-09-18）：历史会话分区目录清单（多分区聚合扫描根，不含 basePath 自身） */
  private legacyRoots: string[] = [];
  /**
   * 2026-11-25（真机 `session_mwpj4amge75a67ec4f`）：sessionId → 已解析的分区根。
   *
   * 分区路由需要判断"哪一份副本有真实消息"，每次 `readdirSync` 成本高且写路径频繁调用；
   * 解析一次后缓存，目录消失时自动失效（见 `partitionRootOf`）。
   */
  private partitionRootCache = new CacheService<string>({
    maxSize: 1024,
    defaultTTL: 0,
    enableAutoCleanup: false,
  });
  /** 多租户 P1：是否自动探测历史分区（租户分区实例为 `false`） */
  private discoverLegacyRoots = true;

  constructor(config: StorageConfig) {
    this.config = config;
    // P2-3：basePath 空串不生效（?? 不拦截空串），统一回退默认目录
    this.basePath =
      config.basePath && config.basePath.trim()
        ? config.basePath
        : resolveSessionsDir();
    // P0-0-2：打印存储构造处 basePath 冻结点实例值（评审#3 增量一）
    logger.info('FileSystemUnifiedStorage:构造 basePath 实例值', {
      basePath: this.basePath,
    });
    this.writer = new AtomicWriter();
    this.legacyRoots = config.legacyRoots ?? [];
    this.discoverLegacyRoots = config.discoverLegacyRoots !== false;
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.basePath, { recursive: true });
    // P0'：兼容读多分区聚合——未显式指定时自动探测历史分区（LIRI_SESSION_LEGACY_ROOTS 可覆盖）
    // 多租户 P1：租户分区实例传 `discoverLegacyRoots: false` ⇒ 不探测本机共享分区（防跨身份串数据）
    if (this.legacyRoots.length === 0 && this.discoverLegacyRoots) {
      this.legacyRoots = resolveLegacySessionPartitionRoots();
      if (this.legacyRoots.length > 0) {
        logger.info("P0' 多分区聚合：探测到历史会话分区", {
          basePath: this.basePath,
          legacyPartitions: this.legacyRoots,
        });
      }
    }
    await this.purgeExpiredTrash();
    await this.loadAllSessions();
    // 2026-11-25：分区分裂遗留的重复副本在启动期合并（补缺失产物 → 残留目录软删）
    await this.consolidateDuplicatePartitions();
    this.initialized = true;
  }

  async close(): Promise<void> {
    // #7 修复：关闭前等待所有 pending 写队列落盘（allSettled 不因单个失败阻塞），
    // 原实现直接清空内存缓存，writeQueues 中未完成的 append/compact 可能丢最后几条消息。
    if (this.writeQueues.size > 0) {
      await Promise.allSettled([...this.writeQueues.values()]);
    }
    this.sessions.clear();
    this.messages.clear();
    this.messageAccessOrder = [];
    this.appendCounts.clear();
    this.appendBytes.clear();
    this.duplicateAppendBytes.clear();
    this.partitionRootCache.clear();
    this.messageLoads.clear();
    this.initialized = false;
  }

  /** .trash 软删除保留时长（P1 修复：TTL 自动清理，防止回收站无限膨胀） */
  private static readonly TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  /**
   * 清理过期 `.trash` 项（mtime 超过 TTL ⇒ 物理删除）。
   *
   * **2026-09-26 修根因**：原实现只扫 `this.basePath` 的 `.trash`，而分区结构是
   * `sessions/<worktreeHash>/{<会话 id>, .trash}`（`resolveSessionsDir()` = **桶**）⇒
   * 实际只清理"当前工作区桶"的回收站。实测后果：遗留 **7023 项 / 212.73MB**：
   * - `sessions/57971aa3/.trash` 97.55MB（当前桶，1–7 天：部分未超期属**正常保留**）；
   * - `sessions/default/.trash` 2.14MB（**其他分区桶**，11–14 天未清）；
   * - `sessions/.trash` **113.04MB**（**旧布局顶层**，19 天未清）。
   *
   * ⇒ 作用域对齐为三层：**当前桶 + 各历史分区桶 + 旧布局顶层（`resolveLegacySessionsDir()`）**。
   * 前两层与"读取范围"一致（`loadAllSessions` 用 `[basePath, ...legacyRoots]`）；第三层是旧布局
   * 残留的回收站（读取已不涉及它），同样按 TTL 规则清理，否则该目录会**无限期**占用。
   */
  private async purgeExpiredTrash(): Promise<void> {
    const roots = [
      this.basePath,
      ...this.legacyRoots,
      resolveLegacySessionsDir(),
    ];
    const uniqueRoots = [...new Set(roots)];
    let removed = 0;
    for (const root of uniqueRoots) {
      removed += await purgeExpiredTrashUnder(
        root,
        FileSystemUnifiedStorage.TRASH_TTL_MS
      );
    }
    if (removed > 0) {
      logger.info('分区回收站清理完成', {
        partitions: uniqueRoots.length,
        removed,
      });
    }
  }

  private async loadAllSessions(): Promise<void> {
    const roots = [this.basePath, ...this.legacyRoots];
    let conflictCount = 0;
    for (const root of roots) {
      conflictCount += await this.scanPartition(root);
    }
    if (conflictCount > 0) {
      // P0'：跨分区重复会话择优（2026-11-25 起与 `partitionRootOf` 同一口径：
      // 消息载荷优先 → updatedAt 取新 → 根顺序），详见 `shouldReplaceLoadedCopy`
      logger.warn(
        "P0' 多分区聚合：检测到跨分区重复会话，已按「消息载荷优先 + updatedAt 取新」合并",
        {
          partitionCount: roots.length,
          conflictCount,
        }
      );
    }
  }

  /**
   * 跨分区同 id 冲突时是否用**后扫描到的副本**替换已加载条目（2026-11-25）。
   *
   * 真机 `sess-goal-start-1794938528619`：basePath 副本（`error` + `failed_stale`，**有消息**）与
   * 历史分区副本（`active`，只有 `session.json`）`updatedAt` 完全相同 ⇒ 原「updatedAt 取新」在平手时
   * 由后扫描者覆盖 ⇒ 内存读到 `active` ⇒ 崩溃恢复判 stale 写回 `error` ⇒ 下个网关实例再读到
   * `active`……**单日重复标记 88 次**（每实例一次，每次一条 WARN + 一次写盘）。
   *
   * 判据与 `partitionRootOf` 对齐，保证"读到的副本 = 写入的副本"：
   * ① 有消息载荷的副本优先；② 同载荷才比 `updatedAt`；③ 平手保留先加载（根顺序，basePath 优先）。
   */
  private shouldReplaceLoadedCopy(
    sessionId: string,
    existing: UnifiedSession,
    incoming: UnifiedSession,
    incomingRoot: string
  ): boolean {
    const existingRoot = this.partitionRootCache.get(sessionId);
    const incomingHasMessages = this.hasMessagePayload(incomingRoot, sessionId);
    const existingHasMessages = existingRoot
      ? this.hasMessagePayload(existingRoot, sessionId)
      : false;
    if (incomingHasMessages !== existingHasMessages) return incomingHasMessages;
    return incoming.updatedAt > existing.updatedAt;
  }

  /**
   * 合并**分区分裂**遗留的重复副本（2026-11-25，真机 `sess-goal-start-1794938528619` / `session_mwpj4amge75a67ec4f`）。
   *
   * 背景：同一 sessionId 在多个分区各有一份目录（历史写入路径漂移的产物），其中一份可能只有
   * `session.json` + `events.jsonl`。路由已按"消息载荷优先"选定实体副本（`partitionRootOf`），
   * 但残留副本里的产物（事件日志 / 记忆）会**永久不可见**，且删除会话后它会以幽灵会话重现。
   *
   * 口径（**只补缺，不覆盖**）：
   * - `session.json` 不合并（元数据已由 `loadAllSessions` 择优，残留副本的那份是旧值）；
   * - 缺失或 0 字节的产物才从残留副本补入（`COPYFILE_EXCL` 双保险，永不覆盖非空内容）；
   * - `events.*` 是**一组**：仅当实体副本没有非空 `events.jsonl` 时整组补入（避免跨日志拼接产生 seq 错乱）；
   * - `.pid` / `.tmp*` 等瞬时产物跳过；
   * - 合并后把残留目录软删进**它自己分区**的 `.trash`（误判可恢复，与 `deleteSession` 同策略）。
   */
  private async consolidateDuplicatePartitions(): Promise<void> {
    const roots = [...new Set([this.basePath, ...this.legacyRoots])];
    if (roots.length < 2) return;

    const idToRoots = new Map<string, string[]>();
    for (const root of roots) {
      let entries: Dirent[];
      try {
        entries = await fs.readdir(root, { withFileTypes: true });
      } catch {
        // @ignore-catch 分区不存在（未创建/已移除）⇒ 该分区无可合并内容
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const sessionId = entry.name;
        if (sessionId.startsWith('.') || sessionId === 'pid') continue;
        const list = idToRoots.get(sessionId);
        if (list) list.push(root);
        else idToRoots.set(sessionId, [root]);
      }
    }

    let consolidated = 0;
    let copiedTotal = 0;
    for (const [sessionId, ownerRoots] of idToRoots) {
      if (ownerRoots.length < 2) continue;
      // 实体副本 = 读/写/删所认定的那一份（缓存已由 loadAllSessions 预热）
      const keeperRoot = this.partitionRootOf(sessionId);
      if (!keeperRoot) continue;
      const copied: string[] = [];
      for (const donorRoot of ownerRoots) {
        if (donorRoot === keeperRoot) continue;
        let donorPresent = false;
        try {
          donorPresent = existsSync(sessionDir(donorRoot, sessionId));
        } catch {
          // sessionDir 对路径越界 id 抛错 ⇒ 该目录名非法，跳过
        }
        // 另一个实例（多网关并行初始化）可能已合并 ⇒ 静默跳过，避免 ENOENT 噪音
        if (!donorPresent) continue;
        // 安全闸（2026-11-25）：**两侧都有消息载荷** = 真实双份数据，不做自动合并/删除
        // （拼接消息与事件无法保证顺序一致）⇒ 只告警，留待人工确认。
        if (this.hasMessagePayload(donorRoot, sessionId)) {
          logger.warn('分区分裂：两侧均有消息载荷，保留双份不自动合并', {
            sessionId,
            keeperRoot,
            donorRoot,
          });
          continue;
        }
        copied.push(
          ...(await this.mergeSessionArtifacts(
            sessionId,
            keeperRoot,
            donorRoot
          ))
        );
        await this.moveSessionDirToTrash(donorRoot, sessionId);
      }
      consolidated += 1;
      copiedTotal += copied.length;
      logger.info('分区分裂副本已合并（残留副本移入其分区 .trash）', {
        sessionId,
        keeperRoot,
        donors: ownerRoots.filter((r) => r !== keeperRoot),
        copied,
      });
    }

    if (consolidated > 0) {
      logger.info('启动期副本合并完成', {
        consolidated,
        copiedFiles: copiedTotal,
      });
    }
  }

  /** 把残留副本里**缺失/空**的产物补进实体副本；返回实际补入的文件名（不覆盖任何非空内容） */
  private async mergeSessionArtifacts(
    sessionId: string,
    keeperRoot: string,
    donorRoot: string
  ): Promise<string[]> {
    const keeperDir = sessionDir(keeperRoot, sessionId);
    const donorDir = sessionDir(donorRoot, sessionId);
    let names: string[];
    try {
      names = await fs.readdir(donorDir);
    } catch {
      // @ignore-catch 残留目录已消失 ⇒ 无可合并
      return [];
    }

    const keeperHasEvents = await this.hasNonEmptyFile(
      path.join(keeperDir, 'events.jsonl')
    );
    const copied: string[] = [];
    for (const name of names) {
      if (name === 'session.json') continue;
      if (name.endsWith('.pid') || name.startsWith('.tmp')) continue;
      if (
        (name === 'events.jsonl' ||
          name === 'events.tail' ||
          name === 'events.idx') &&
        keeperHasEvents
      ) {
        // 实体副本已有事件日志 ⇒ 不拼接（跨日志行号/seq 无法对齐，残留事件保留在 .trash）
        continue;
      }
      if (
        !(await this.shouldCopyArtifact(
          path.join(keeperDir, name),
          path.join(donorDir, name)
        ))
      ) {
        continue;
      }
      try {
        await fs.copyFile(
          path.join(donorDir, name),
          path.join(keeperDir, name),
          fsConstants.COPYFILE_EXCL
        );
        copied.push(name);
      } catch (err) {
        // @ignore-catch 单个产物补入失败不应中断其余产物/其它会话（记录后继续）
        logger.warn('副本合并：补入产物失败，跳过', {
          sessionId,
          name,
          keeperRoot,
          donorRoot,
          error: String(err),
        });
      }
    }
    return copied;
  }

  /** 补入判据：实体副本缺失/空，且残留副本该文件**非空** */
  private async shouldCopyArtifact(
    keeperPath: string,
    donorPath: string
  ): Promise<boolean> {
    const donor = await this.fileSize(donorPath);
    if (donor <= 0) return false;
    return (await this.fileSize(keeperPath)) === 0;
  }

  private async fileSize(filePath: string): Promise<number> {
    try {
      const stat = await fs.stat(filePath);
      return stat.isFile() ? stat.size : -1;
    } catch {
      // @ignore-catch 文件不存在 ⇒ 0（按"缺失"处理，可被补入）
      return 0;
    }
  }

  private async hasNonEmptyFile(filePath: string): Promise<boolean> {
    return (await this.fileSize(filePath)) > 0;
  }

  /**
   * P0'：扫描单个分区目录，加载各 session_* 目录内的 session.json 到内存。
   * 返回与该会话已加载条目发生 id 冲突的条数（由 loadAllSessions 聚合计数）。
   */
  private async scanPartition(root: string): Promise<number> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return 0;
    }

    let conflicts = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sessionId = entry.name;
      // KB-SCAN-SKIP（2026-08-29 进一步排查）：跳过系统目录——.trash（软删除回收站）、
      // .corrupt（损坏隔离）、pid（PID 占位）。原实现把它们当会话扫描：读 session.json
      // ENOENT 后尝试"隔离"整个 .trash 到 .corrupt（侥幸失败，若成功会错位 71 个回收站
      // 会话），且每次启动刷 ENOENT warn 噪音（.trash/pid）。
      if (sessionId.startsWith('.') || sessionId === 'pid') continue;
      const filePath = sessionFilePath(root, sessionId);
      try {
        const data = await fs.readFile(filePath, 'utf-8');
        const session: UnifiedSession = JSON.parse(data);
        const existing = this.sessions.get(sessionId);
        if (existing) {
          conflicts++;
          if (!this.shouldReplaceLoadedCopy(sessionId, existing, session, root))
            continue;
        }
        this.sessions.set(sessionId, session);
        // 记录元数据来源分区：写路径经 `partitionRootOf` 命中该缓存 ⇒ "读到的副本 = 写入的副本"
        this.partitionRootCache.set(sessionId, root);
      } catch (err) {
        // BUG-07（2026-09-16）：区分"僵尸目录"与"真损坏"。
        // ENOENT（session.json 缺失 = 会话已删/回收站残留）是正常状态，直接跳过；
        // 仅 SyntaxError（JSON 半写/手改坏 = 真损坏）才隔离到 <root>/.corrupt/ 并告警。
        // 原实现把所有错误一并走隔离分支，且隔离 rename 对已缺失目录再次 ENOENT → 每个
        // 僵尸目录刷 2 条 warn 噪音。
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          logger.debug('跳过僵尸会话目录（session.json 不存在）', {
            sessionId,
            filePath,
          });
          continue;
        }
        // P2-16 修复：损坏的 session.json（断电半写/手动编辑出错）此前静默跳过，
        // 用户以为会话丢失。改为隔离到 <root>/.corrupt/{id}/（连同 messages）并告警，
        // 保留恢复路径而非无声消失。
        logger.warn('会话文件损坏，隔离到 .corrupt/', {
          sessionId,
          filePath,
          error: String(err),
          errorName: (err as Error)?.name,
          errorCode: (err as NodeJS.ErrnoException)?.code,
        });
        try {
          const corruptDir = path.join(root, '.corrupt', sessionId);
          await fs.rename(sessionDir(root, sessionId), corruptDir);
        } catch (renameErr) {
          logger.warn('隔离损坏会话目录失败', {
            sessionId,
            error: String(renameErr),
            errorCode: (renameErr as NodeJS.ErrnoException)?.code,
          });
        }
        continue;
      }

      // P1-3 修复：initialize 不再预载全部会话消息（懒加载，见 ensureMessagesLoaded）
    }
    return conflicts;
  }

  /**
   * P1-3 修复：消息按需加载 + 缓存上限逐出。
   * 原实现 initialize 时把全部会话消息读入内存（无上限）；现改为：
   * - 首次访问某会话消息时才读盘（懒加载）
   * - messages Map 超 MESSAGE_CACHE_MAX 个会话时逐出最久未访问者
   * loadMessages 反向去重幂等，逐出后再次访问重新加载安全。
   */
  private static readonly MESSAGE_CACHE_MAX = 50;
  /** 2026-12-26（Phase 35）：消息缓存默认字节预算（可用 env 覆盖） */
  private static readonly MESSAGE_CACHE_DEFAULT_MAX_BYTES = 128 * 1024 * 1024;
  private messageAccessOrder: string[] = [];
  private messageCacheEvictions = 0;

  /** 诊断/测试：消息缓存会话数、估算字节与逐出计数 */
  getMessageCacheStats(): {
    sessions: number;
    maxSessions: number;
    maxBytes: number;
    estimatedBytes: number;
    evictions: number;
  } {
    let estimatedBytes = 0;
    for (const msgs of this.messages.values()) {
      estimatedBytes += this.estimateMessagesBytes(msgs);
    }
    return {
      sessions: this.messages.size,
      maxSessions: this.messageCacheMaxCount(),
      maxBytes: this.messageCacheMaxBytes(),
      estimatedBytes,
      evictions: this.messageCacheEvictions,
    };
  }

  private messageCacheMaxCount(): number {
    const level = getMemoryPressureMonitor().currentLevel();
    if (level >= 2) return 16;
    if (level === 1) return 32;
    return FileSystemUnifiedStorage.MESSAGE_CACHE_MAX;
  }

  private messageCacheMaxBytes(): number {
    const raw = configManager.env('SESSION_MESSAGE_CACHE_MAX_BYTES', '');
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;
    const base =
      Number.isFinite(parsed) && parsed > 0
        ? parsed
        : FileSystemUnifiedStorage.MESSAGE_CACHE_DEFAULT_MAX_BYTES;
    const level = getMemoryPressureMonitor().currentLevel();
    if (level >= 2) return Math.max(16 * 1024 * 1024, Math.floor(base * 0.25));
    if (level === 1) return Math.max(32 * 1024 * 1024, Math.floor(base * 0.5));
    return base;
  }

  private estimateMessagesBytes(messages: UnifiedMessage[]): number {
    let bytes = 0;
    for (const msg of messages) {
      const content = msg.content as unknown;
      bytes +=
        typeof content === 'string'
          ? content.length
          : JSON.stringify(content ?? '').length;
      // 结构字段（id/role/metadata/tool_calls 等）近似常量开销
      bytes += 256;
    }
    return bytes;
  }

  private async ensureMessagesLoaded(
    sessionId: string,
    skipMissingReconciliation = false
  ): Promise<void> {
    if (this.messages.has(sessionId)) {
      this.touchMessageAccess(sessionId);
      return;
    }
    let pending = this.messageLoads.get(sessionId);
    if (!pending) {
      pending = this.loadMessages(sessionId, skipMissingReconciliation);
      this.messageLoads.set(sessionId, pending);
      void pending.finally(() => {
        if (this.messageLoads.get(sessionId) === pending)
          this.messageLoads.delete(sessionId);
      });
    }
    await pending;
    this.touchMessageAccess(sessionId);
    this.evictMessageCacheIfNeeded();
  }

  private touchMessageAccess(sessionId: string): void {
    const idx = this.messageAccessOrder.indexOf(sessionId);
    if (idx !== -1) this.messageAccessOrder.splice(idx, 1);
    this.messageAccessOrder.push(sessionId);
  }

  private evictMessageCacheIfNeeded(): void {
    const maxCount = this.messageCacheMaxCount();
    const maxBytes = this.messageCacheMaxBytes();
    let totalBytes = 0;
    for (const msgs of this.messages.values()) {
      totalBytes += this.estimateMessagesBytes(msgs);
    }
    let guard = this.messageAccessOrder.length;
    while (
      (this.messageAccessOrder.length > maxCount ||
        totalBytes > maxBytes) &&
      guard-- > 0
    ) {
      const oldest = this.messageAccessOrder.shift();
      if (!oldest) break;
      // P1-7：排队写或加载中的会话不得淘汰（淘汰后从空数组起步会丢历史/更新）
      if (this.writeQueues.has(oldest) || this.messageLoads.has(oldest)) {
        this.messageAccessOrder.push(oldest);
        continue;
      }
      const evicted = this.messages.get(oldest);
      if (evicted) totalBytes -= this.estimateMessagesBytes(evicted);
      this.messages.delete(oldest);
      this.appendCounts.delete(oldest);
      this.appendBytes.delete(oldest);
      this.duplicateAppendBytes.delete(oldest);
      this.messageCacheEvictions += 1;
    }
  }

  private async loadMessages(
    sessionId: string,
    skipMissingReconciliation = false
  ): Promise<void> {
    // A（2026-09-26）：读**实体所在分区**的消息文件（历史分区会话不再恒 ENOENT）
    const root = this.rootFor(sessionId);
    const filePath = messagesFilePath(root, sessionId);
    const dirPath = sessionDir(root, sessionId);
    try {
      // M8（2026-10-30）：**分片兼容读** —— 分片按序号升序在前、活动尾文件 `messages.jsonl` 在后；
      // 无分片时与原实现逐字等价（单次 readFile）。尾文件缺失但存在分片 ⇒ 按分片读取
      // （**不**走 K-6 僵尸自愈，否则会删掉真实历史）。
      const segments = await listMessageSegments(dirPath);
      const parts: string[] = [];
      for (const name of segments) {
        parts.push(await fs.readFile(path.join(dirPath, name), 'utf-8'));
      }
      try {
        parts.push(await fs.readFile(filePath, 'utf-8'));
      } catch (tailErr) {
        if (segments.length === 0) throw tailErr;
        logger.warn('loadMessages:尾文件缺失但存在分片，按分片读取', {
          sessionId,
          segments: segments.length,
          filePath,
        });
      }
      const data = parts.join('\n');
      const lines = data.split('\n').filter((l) => l.trim().length > 0);
      // 增量写入方案（2026-08-14）：updateMessage 改为追加后同 id 可能多行，
      // 反向去重——后写覆盖先写（Map.set 天然覆盖），兼容旧全量重写格式
      // （旧格式无重复 id，行为不变）。注意与 updateMessage 的追加必须同步落地。
      const msgMap = new Map<string, UnifiedMessage>();
      let badLines = 0;
      for (const line of lines) {
        try {
          const msg: UnifiedMessage = JSON.parse(line);
          msgMap.set(msg.id, msg);
        } catch {
          // BUG-5 修复：坏行跳过并计数，不再让整行 JSON.parse 抛错清空整会话——
          // 原实现任一行损坏即 messages.set([], 后续 compact 全量重写会物理覆盖磁盘正常消息。
          badLines++;
        }
      }
      if (badLines > 0) {
        logger.warn('loadMessages:存在损坏行，已跳过（其余消息保留）', {
          sessionId,
          badLines,
          totalLines: lines.length,
          filePath,
        });
      }
      this.messages.set(sessionId, [...msgMap.values()]);
      // H6：loadMessages 校准消息计数（去重后真实条数）
      this.messageCounts.set(sessionId, msgMap.size);
      // P1-5：读取即校准用户面计数 —— 存量会话（升级前无 `metadata.messageCount`）在首次
      // 打开时自动补齐并落盘，此后列表直接读元数据即可。
      await this.syncConversationCounts(sessionId);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 仅文件不存在/IO 失败等整体异常才置空（与旧行为一致）
      this.messages.set(sessionId, []);
      this.messageCounts.set(sessionId, 0);
      // 2026-12-26（Phase 34）：删除路径读取 messageIds 时缺文件属预期（空会话），
      // 静默返回且不触发 K-6 自愈（外层 deleteSession 正在执行）。
      if (skipMissingReconciliation && code === 'ENOENT') {
        return;
      }
      logger.warn('loadMessages:读取消息文件失败', {
        sessionId,
        filePath,
        code,
        error: String(error),
      });

      // K-6 P2 会话 ENOENT 自愈：messages.jsonl ENOENT 但 session.json 存在
      // → 磁盘会话目录部分文件丢失（messages.jsonl 被删但元数据还在），
      //   自动软删除会话，避免上层列表出现切不出消息的"僵尸 session"。
      if (code === 'ENOENT') {
        // ②-1（2026-09-26）：本进程已软删过该会话 ⇒ 不再重复自愈。
        // 每次自愈 = 一个 `.trash` 残骸；实测单会话被删到 533 次即由此而来。
        if (this.deletedSessionIds.has(sessionId)) {
          return;
        }
        const metaPath = sessionFilePath(root, sessionId);
        try {
          if (existsSync(metaPath)) {
            // ②-2（2026-09-26）数据保护：目录内除 `session.json` 外还有其它产物
            // （`events.jsonl` / `memory.md` 等）⇒ 不是"空壳僵尸"——删进 `.trash` 会丢真实
            // 数据（事件日志可重建消息投影）⇒ 只告警，不自愈。
            const artifacts = this.listArtifactsBeyondSessionJson(sessionId);
            if (artifacts.length > 0) {
              logger.warn(
                'K-6 loadMessages: 会话目录含其它产物,跳过自愈（避免丢数据）',
                { sessionId, artifacts }
              );
              return;
            }
            logger.warn(
              'K-6 loadMessages: messages.jsonl 丢失但 session.json 存在，自动软删除僵尸会话',
              { sessionId, messagesPath: filePath, sessionMetaPath: metaPath }
            );
            // 同步清理内存索引（删除会话元数据 + messages）+ 目录 rename 到 .trash
            await this.deleteSession(sessionId);
          }
        } catch (cleanErr) {
          // 自愈失败不能阻塞上层 getMessages（CS03：回退吞错 + 记录）
          logger.warn('K-6 loadMessages: 自动软删除失败，已吞错避免阻塞上层', {
            sessionId,
            error: String(cleanErr),
          });
        }
      }
    }
  }

  /**
   * 列出会话目录内**除 `session.json` 之外**的产物（K-6 自愈的数据保护判据）。
   *
   * 读目录失败时**返回非空**（`['<unreadable>']`）⇒ 调用方不自愈 —— fail-closed：
   * 宁可留住可能有真实数据的会话，也不因"读不到目录"把它删进 `.trash`。
   */
  private listArtifactsBeyondSessionJson(sessionId: string): string[] {
    try {
      return readdirSync(sessionDir(this.rootFor(sessionId), sessionId)).filter(
        (name) => name !== 'session.json'
      );
    } catch (err) {
      logger.warn('K-6 自愈:读取会话目录失败,跳过自愈（避免误删数据）', {
        sessionId,
        error: String(err),
      });
      return ['<unreadable>'];
    }
  }

  private async persistSession(session: UnifiedSession): Promise<void> {
    // TB-14（2026-09-24）写侧拦截：外部进程已删除 ⇒ 拒绝落盘（否则 mkdir 会把目录重建）
    if (this.isExternallyDeleted(session.id)) {
      logger.warn(
        'persistSession:会话已被外部进程删除,拒绝落盘并摘除内存条目',
        {
          sessionId: session.id,
        }
      );
      this.forgetSession(session.id);
      return;
    }
    // A（2026-09-26）：写到**实体所在分区**——历史分区会话就地更新，不在当前分区凭空造副本
    const root = this.rootFor(session.id);
    const dir = sessionDir(root, session.id);
    await fs.mkdir(dir, { recursive: true });
    await this.writer.writeJSON(sessionFilePath(root, session.id), session);
  }

  /**
   * P1-5（2026-11-05）：把**用户面计数**写进 `metadata.messageCount` / `metadata.roundCount`。
   *
   * 为什么在存储层维护：列表接口不能为几十个会话逐个解析 `messages.jsonl`（会拖慢 30s 轮询），
   * 而 `chatSessions[].messages` 对未打开/已卸载会话只是**切片**（真机：详情 698 条 vs 列表 7 条）。
   * 存储层是消息的唯一写入口 ⇒ 在这里增量维护并落盘，列表零额外 IO 且跨重启准确（R08-001）。
   *
   * 口径由 infra `computeConversationCounts` 单点定义（user + assistant，排除 tool 与任务分区消息）；
   * 仅在计数变化时落盘（同一条消息的多次 `updateMessage` 不产生元数据写放大）。
   */
  private async syncConversationCounts(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    const messages = this.messages.get(sessionId);
    if (!session || !messages) return;
    const { messageCount, roundCount } = computeConversationCounts(messages);
    // 2026-12-03：`totalMessages`（**原始投影行数**）也在此同步 —— 压缩写回（replaceMessages）
    // 后若不更新，session.json 会短暂保留压缩前条数（列表/重启前的读数不一致）。
    const totalMessages = messages.length;
    const metadata = session.metadata as Record<string, unknown> | undefined;
    if (
      metadata?.messageCount === messageCount &&
      metadata?.roundCount === roundCount &&
      metadata?.totalMessages === totalMessages
    ) {
      return;
    }
    session.metadata = {
      ...session.metadata,
      messageCount,
      roundCount,
      totalMessages,
    };
    this.sessions.set(sessionId, session);
    try {
      await this.persistSession(session);
    } catch (err) {
      /* @ignore-catch — 计数只是列表投影，落盘失败不阻断消息写/读（下次写或读会再校准） */
      logger.warn('会话计数落盘失败（非致命，稍后自动校准）', {
        sessionId,
        messageCount,
        roundCount,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async persistMessageAppend(
    sessionId: string,
    message: UnifiedMessage
  ): Promise<void> {
    // BUG-I 修复（2026-08-26）：会话已删除（软删除）后拦截后续落盘，
    // 防止 mkdir recursive 在 .trash 外重建目录导致"幽灵复活"
    if (this.deletedSessionIds.has(sessionId)) {
      logger.warn('deleteSession:已删除会话的活跃流落盘被拦截', {
        sessionId,
        messageId: message.id,
      });
      return;
    }
    // TB-14（2026-09-24）：外部进程已删除 ⇒ 同样拒绝落盘（防幽灵复活）
    if (this.isExternallyDeleted(sessionId)) {
      logger.warn(
        'persistMessageAppend:会话已被外部进程删除,拒绝落盘并摘除内存条目',
        {
          sessionId,
          messageId: message.id,
        }
      );
      this.forgetSession(sessionId);
      return;
    }
    const root = this.rootFor(sessionId); // A：消息写与实体同分区
    const dir = sessionDir(root, sessionId);
    await fs.mkdir(dir, { recursive: true });
    const line = JSON.stringify(message) + '\n';
    await this.writer.append(messagesFilePath(root, sessionId), line);
  }

  private async persistMessagesRewrite(
    sessionId: string,
    messages: UnifiedMessage[]
  ): Promise<void> {
    // BUG-I 修复（2026-08-26）：同 persistMessageAppend，拦截已删除会话的重写
    if (this.deletedSessionIds.has(sessionId)) {
      logger.warn('deleteSession:已删除会话的消息重写被拦截', {
        sessionId,
        messageCount: messages.length,
      });
      return;
    }
    // TB-14（2026-09-24）：外部进程已删除 ⇒ 同样拒绝落盘（防幽灵复活）
    if (this.isExternallyDeleted(sessionId)) {
      logger.warn(
        'persistMessagesRewrite:会话已被外部进程删除,拒绝落盘并摘除内存条目',
        {
          sessionId,
          messageCount: messages.length,
        }
      );
      this.forgetSession(sessionId);
      return;
    }
    const root = this.rootFor(sessionId); // A：全量重写与实体同分区
    const dir = sessionDir(root, sessionId);
    await fs.mkdir(dir, { recursive: true });
    const lines = messages.map((m) => JSON.stringify(m));
    // M8（2026-10-30）：compact 重写同样输出**分片布局** —— 否则每次 compact 都把全量历史
    // 写回单个 `messages.jsonl`，分片被还原成重复内容（体积回到 17 MB）。
    // 仅对**有事件日志**的会话启用分片：v0 legacy 的投影是唯一真源，切分会让
    // `MessageToEventMigrator` 只读到尾段 ⇒ 丢数据。
    const canSegment = existsSync(path.join(dir, 'events.jsonl'));
    if (!canSegment) {
      await this.writer.write(
        messagesFilePath(root, sessionId),
        `${lines.join('\n')}\n`
      );
      return;
    }
    const { chunks } = planMessageSplit(
      lines.map((line) => Buffer.byteLength(line, 'utf-8') + 1),
      {
        maxBytes: MESSAGE_SEGMENT_MAX_BYTES,
        maxLines: MESSAGE_SEGMENT_MAX_LINES,
      }
    );
    const keep = new Set<string>();
    for (let i = 0; i < chunks.length - 1; i++) {
      const name = segmentFileName(i + 1);
      keep.add(name);
      const { from, to } = chunks[i];
      await this.writer.write(
        path.join(dir, name),
        `${lines.slice(from, to).join('\n')}\n`
      );
    }
    const tail = chunks[chunks.length - 1];
    await this.writer.write(
      messagesFilePath(root, sessionId),
      `${lines.slice(tail.from, tail.to).join('\n')}\n`
    );
    // 清理上次布局残留的分片（本次块数变少时避免陈旧分片被读到）
    for (const name of await listMessageSegments(dir)) {
      if (keep.has(name)) continue;
      try {
        await fs.rm(path.join(dir, name), { force: true });
      } catch (rmErr) {
        // @ignore-catch 残留分片删除失败不影响正确性（读侧按 id 反向去重，后写覆盖先写）
        logger.warn('persistMessagesRewrite: 清理陈旧分片失败', {
          sessionId,
          name,
          error: String(rmErr),
        });
      }
    }
  }

  /**
   * 将写操作按会话串行化执行：前一个操作完成（无论成败）后才执行下一个，
   * 保证同一会话的 append/compact 不跨 syscall 竞争。队列尾部自动清理。
   */
  private enqueueWrite(
    sessionId: string,
    op: () => Promise<void>,
    skipDeletedGuard = false
  ): Promise<void> {
    // H5 修复（K-6 幽灵消息）：闭包执行前重新检查 deletedSessionIds。
    // deleteSession 软删除（清空内存 Map + rename 目录）后，若 addMessage/updateMessage
    // 等排队写入仍在队列中执行，会往内存 Map 追加（磁盘目录已不存在）
    // 造成「内存有、磁盘无」的幽灵消息。与 persistMessageAppend/persistMessagesRewrite
    // 的 BUG-I 拦截对齐，保证「内存不写入 + 磁盘不写入」同时成立。
    const run = (): Promise<void> => {
      if (!skipDeletedGuard && this.deletedSessionIds.has(sessionId)) {
        logger.warn('enqueueWrite:已删除会话的队列写操作被拦截', { sessionId });
        return Promise.resolve();
      }
      return op();
    };
    const prev = this.writeQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(run, run);
    this.writeQueues.set(sessionId, next);
    next
      .finally(() => {
        if (this.writeQueues.get(sessionId) === next) {
          this.writeQueues.delete(sessionId);
        }
      })
      .catch(() => {
        // 错误由调用方处理，队列清理不抛
      });
    return next;
  }

  /**
   * 2026-11-18（真机 `session_mwkthat73b80a6724f`）：**单消息重复快照**字节记账。
   *
   * 同一 messageId 每被整行追加一次（blocks 变化 ⇒ N-51 的"内容无变化即跳过"不命中），
   * 就把该行字节累加到本消息头上；达预算即复用既有 `enqueueCompact` 折叠成一行。
   * 之所以按**消息**而不是只按会话累计：一条携带上千 blocks 的消息（≈338 KB/行）会让
   * 会话级 2 MB 阈值毫无保护作用 —— 实测 6 行 ≈1.94 MB 恰好卡在阈值下方。
   *
   * 不做去重判定、不改写盘格式：只把"何时 compact"多一个结构化触发条件（无行为语义变化）。
   */
  private trackDuplicateAppend(
    sessionId: string,
    messageId: string,
    appendedBytes: number
  ): void {
    const budget =
      this.config.duplicateAppendBudgetBytes ??
      DEFAULT_DUPLICATE_APPEND_BUDGET_BYTES;
    if (budget <= 0) return;
    let perMessage = this.duplicateAppendBytes.get(sessionId);
    if (!perMessage) {
      perMessage = new Map();
      this.duplicateAppendBytes.set(sessionId, perMessage);
    }
    const accumulated = (perMessage.get(messageId) ?? 0) + appendedBytes;
    if (accumulated < budget) {
      perMessage.set(messageId, accumulated);
      return;
    }
    perMessage.delete(messageId);
    logger.info('updateMessage: 单消息重复快照达预算，触发 compact', {
      sessionId,
      messageId,
      appendedBytes: accumulated,
      budget,
    });
    this.enqueueCompact(sessionId);
  }

  /**
   * P2-4①（2026-11-28，真机 `session_mwz477wj251057474e`）：**回合收尾折叠重复快照**。
   *
   * 实测：一条助手消息在一次工具轮内被整行追加 **42 份**（每份都是该消息的完整快照，
   * 327 B → 39 KB 递增），单条消息累计 ≈630 KB；该会话投影 2.83 MB / 328 行。
   * 既有两道阈值（追加 100 次 / 2 MB、单消息 1 MB）在"单条 630 KB"时都够不着 ⇒ 一行没折叠。
   *
   * 口径：**只在有重复快照时**才重写（`duplicateAppendBytes` 非空）；无重复即 no-op，
   * 不产生额外 O(n) 重写。折叠不改内容（读侧本就按 id 反向去重、后写覆盖）。
   *
   * 调用时机由上层在**回合收尾**决定（流式期间仍按增量追加，不阻塞流）。
   */
  /**
   * 2026-12-03：**用给定消息集替换投影**（对话压缩提交后写回，跨重启保持压缩结果）。
   *
   * 与 `foldMessageProjection` 同用 `persistMessagesRewrite`（分片布局 + 陈旧分片清理）；
   * 区别是本方法不依赖"重复追加记账"，以调用方给的消息集为唯一真相。
   */
  async replaceMessages(
    sessionId: string,
    messages: UnifiedMessage[]
  ): Promise<void> {
    await this.ensureMessagesLoaded(sessionId);
    return this.enqueueWrite(sessionId, async () => {
      const replaced = messages.map((m) => ({ ...m }));
      this.messages.set(sessionId, replaced);
      this.messageCounts.set(sessionId, replaced.length);
      // 全量重写后重复记账清零（与 foldMessageProjection 同口径）
      this.duplicateAppendBytes.delete(sessionId);
      this.appendCounts.delete(sessionId);
      this.appendBytes.delete(sessionId);
      await this.persistMessagesRewrite(sessionId, replaced);
      await this.syncConversationCounts(sessionId);
    });
  }

  async foldMessageProjection(sessionId: string): Promise<void> {
    const perMessage = this.duplicateAppendBytes.get(sessionId);
    if (!perMessage || perMessage.size === 0) return;
    await this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId);
      if (!msgs) return;
      // 全量重写后重复行已折叠 ⇒ 会话级/单消息记账一并清零
      this.duplicateAppendBytes.delete(sessionId);
      this.appendCounts.delete(sessionId);
      this.appendBytes.delete(sessionId);
      const startedAt = Date.now();
      await this.persistMessagesRewrite(sessionId, msgs);
      logger.info('foldMessageProjection: 回合收尾折叠投影', {
        sessionId,
        messageCount: msgs.length,
        elapsedMs: Date.now() - startedAt,
      });
    });
  }

  /**
   * 定期 compact 异步化（第 6 条）：把"全量重写 + 读回校验"作为一个 op 排入
   * per-session 写队列，fire-and-forget——调用方不等 compact 完成，消除
   * updateMessage 主流程的同步阻塞。队列串行保证与 append 不跨 syscall 竞争
   * （P0-1 语义保留）；op 执行时读取当前内存快照（触发后到执行间的更新一并
   * 落盘，不丢数据）。enqueueWrite 内部已挂 catch，无需担心 unhandledRejection。
   */
  private enqueueCompact(sessionId: string): void {
    void this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId);
      if (!msgs) return;
      // 全量重写后重复行已被折叠 ⇒ 单消息重复字节记账一并清零（2026-11-18）
      this.duplicateAppendBytes.delete(sessionId);
      logger.debug('compact:新链 FileSystemUnifiedStorage 异步 compact 执行', {
        sessionId,
      });
      logger.info('compact 异步执行开始', {
        sessionId,
        memoryMessageCount: msgs.length,
      });
      const compactStart = Date.now();
      await this.persistMessagesRewrite(sessionId, msgs);
      const compactElapsedMs = Date.now() - compactStart;
      // 读回磁盘行数校验一致性——增量追加期间同 id 可能多行，compact 全量
      // 重写后应回到"每消息一行"（行数 == 内存唯一消息数）。差异定位同
      // updateMessage 原逻辑（diffDiskVsMemory）。
      let diskLineCount = -1;
      let consistencyDiff: {
        duplicatedIds: Array<{ id: string; count: number }>;
        missingIds: string[];
        orphanIds: string[];
      } | null = null;
      try {
        // M8（2026-10-30）：校验也必须读**分片 + 尾文件**的拼接 —— 只看尾文件会把
        // 分片里的旧消息误报成 missingIds（噪音日志，且掩盖真实差异）。
        const root = this.rootFor(sessionId); // A：校验同一分区
        const dir = sessionDir(root, sessionId);
        const parts: string[] = [];
        for (const name of await listMessageSegments(dir)) {
          parts.push(await fs.readFile(path.join(dir, name), 'utf-8'));
        }
        parts.push(
          await fs.readFile(messagesFilePath(root, sessionId), 'utf-8')
        );
        const diskLines = parts
          .join('\n')
          .split('\n')
          .filter((l) => l.trim().length > 0);
        diskLineCount = diskLines.length;
        if (diskLineCount !== msgs.length) {
          consistencyDiff = diffDiskVsMemory(sessionId, diskLines, msgs);
        }
      } catch {
        // 读取失败不影响主流程（-1 表示校验未执行）
      }
      if (consistencyDiff) {
        logger.warn('compact 异步完成但一致性校验失败', {
          sessionId,
          compactElapsedMs,
          memoryMessageCount: msgs.length,
          diskLineCount,
          ...consistencyDiff,
          impact:
            '仅 duplicatedIds 时可安全忽略（读取不受影响）；含 missingIds/orphanIds 需人工排查',
        });
      } else {
        logger.info('compact 异步完成', {
          sessionId,
          compactElapsedMs,
          memoryMessageCount: msgs.length,
          diskLineCount,
          consistent: diskLineCount === msgs.length,
        });
      }
    });
  }

  async createSession(session: UnifiedSession): Promise<string> {
    await this.enqueueWrite(
      session.id,
      async () => {
        // TB-14（2026-09-24）：**先落盘、后入内存** —— 建立"内存 Map ⊆ 磁盘目录"不变式，
        // 使 getSession/listSessions 新增的磁盘回查不会与创建过程竞争（§1.6 写前持久化）。
        await this.persistSession(session);
        // KB-SESSION-INIT（2026-08-29）：创建即建空 messages.jsonl——原懒创建（首条消息
        // append 才建文件）使"新建未发消息"的合法空会话无消息文件，被 K-6 误判为僵尸会话
        // 软删除（重启后用户新建的空会话消失）。与 Write-Ahead 一致：元数据与消息文件同时
        // 落盘；真正的僵尸（文件确实丢失）仍由 K-6 防护保留。
        const root = this.rootFor(session.id); // A：与 persistSession 同分区
        const msgPath = messagesFilePath(root, session.id);
        if (!existsSync(msgPath)) {
          await fs.mkdir(sessionDir(root, session.id), {
            recursive: true,
          });
          await fs.writeFile(msgPath, '', 'utf-8');
        }
        this.sessions.set(session.id, { ...session });
        this.messages.set(session.id, []);
        // P1-4（2026-12-22）：同 id 重建（渠道确定性 id / 恢复重建）必须清除删除墓碑，
        // 否则该会话在本进程内永久无法写入（updateSession/addMessage/enqueueWrite 被拦）。
        this.deletedSessionIds.delete(session.id);
      },
      true
    );
    return session.id;
  }

  /**
   * 解析会话**实体实际所在的分区根**（A：分区路由，2026-09-26 治本修复）。
   *
   * 返回 `null` = 该会话在**任何分区都不存在**（未创建 / 已被软删）。
   *
   * **为什么必须有它（`.trash` 高速累积的真实根因）**：会话实体可能位于历史分区
   * （如 `sessions/default/`），而原实现把 `session.json` / `messages.jsonl` 恒读写于
   * `this.basePath` ⇒ ① 读消息**永远 ENOENT**（历史分区的消息读不到）⇒ 被判"僵尸"软删；
   * ② 同时 `isSessionDirPresent` 因历史分区副本返回 true ⇒ 写盘放行，并在 basePath **新建
   * "只有 `session.json`"的副本** ⇒ 副本下一轮又判僵尸 ⇒ **每次启动一个残骸、无终止条件**
   * （实测单会话被删 **533 次**、`.trash` **7002 项**）。⇒ 读、写、删统一以"实体所在分区"为准。
   */
  private partitionRootOf(sessionId: string): string | null {
    // 缓存命中：仅当该分区目录仍在时有效（被软删/物理删 ⇒ 失效重算）
    const cached = this.partitionRootCache.get(sessionId);
    if (cached) {
      try {
        if (existsSync(sessionDir(cached, sessionId))) return cached;
      } catch {
        // sessionDir 对路径越界 id 抛错 ⇒ 缓存失效
      }
      this.partitionRootCache.delete(sessionId);
    }

    let best: PartitionCandidate | null = null;
    let candidateCount = 0;
    for (const root of [this.basePath, ...this.legacyRoots]) {
      let dir: string;
      try {
        dir = sessionDir(root, sessionId);
      } catch {
        // sessionDir 对路径越界 id 抛错 ⇒ 该 id 非法，视为不存在
        continue;
      }
      if (!existsSync(dir)) continue;
      candidateCount += 1;
      const candidate: PartitionCandidate = {
        root,
        hasMessages: this.hasMessagePayload(root, sessionId),
        metaMtimeMs: this.sessionMetaMtimeMs(root, sessionId),
      };
      // 排序键：① 有真实消息载荷优先 ② session.json 更新者优先 ③ 根顺序（basePath 优先）
      if (
        best === null ||
        (candidate.hasMessages && !best.hasMessages) ||
        (candidate.hasMessages === best.hasMessages &&
          candidate.metaMtimeMs > best.metaMtimeMs)
      ) {
        best = candidate;
      }
    }
    if (best === null) return null;

    this.partitionRootCache.set(sessionId, best.root);
    // 只在"同一会话在多个分区各有一份目录"（真实分裂）时留痕，避免正常跨分区读取刷日志
    if (candidateCount > 1 && best.root !== this.basePath) {
      logger.info(
        'partitionRootOf:会话存在多分区副本,按消息载荷/更新时间为准',
        {
          sessionId,
          chosen: best.root,
          basePath: this.basePath,
          candidateCount,
        }
      );
    }
    return best.root;
  }

  /**
   * 该分区副本是否持有**真实消息载荷**（活动尾文件 `messages.jsonl` 或任一分片）。
   *
   * 2026-11-25（真机 `session_mwpj4amge75a67ec4f`）：同一 sessionId 在两个分区各留一份目录，
   * 其中一份只有 `session.json`（+ `events.jsonl`），另一份才有消息。原判定只看"目录是否存在"
   * ⇒ 命中半份副本 ⇒ `loadMessages` ENOENT ⇒ 后续被判僵尸。
   */
  private hasMessagePayload(root: string, sessionId: string): boolean {
    let dir: string;
    try {
      dir = sessionDir(root, sessionId);
      if (existsSync(path.join(dir, 'messages.jsonl'))) return true;
      return readdirSync(dir).some((name) => MESSAGE_SEGMENT_RE.test(name));
    } catch {
      // @ignore-catch 目录不可读/路径非法 ⇒ 视为无载荷（其余候选分区仍可入选）
      return false;
    }
  }

  /** 分区副本 `session.json` 的 mtime（毫秒）；缺失/不可读 ⇒ 0（排序垫底） */
  private sessionMetaMtimeMs(root: string, sessionId: string): number {
    try {
      return statSync(sessionFilePath(root, sessionId)).mtimeMs;
    } catch {
      // @ignore-catch 半损副本可能无 session.json ⇒ 不参与"更新者优先"
      return 0;
    }
  }

  /**
   * 该会话的**读写根**：实体所在分区优先；尚不存在于任何分区时用当前分区
   * （读 ⇒ 自然 ENOENT；创建 ⇒ 落在当前分区）。
   *
   * 与 `partitionRootOf` 的唯一区别是"不存在时的兜底"——`persistSession` / 消息写 /
   * `deleteSession` 都需要它，以保证**同一会话的读、写、删落在同一分区**。
   */
  private rootFor(sessionId: string): string {
    return this.partitionRootOf(sessionId) ?? this.basePath;
  }

  /**
   * 会话目录是否仍存在于磁盘？（多分区：basePath 或任一历史分区命中即算存在）
   *
   * TB-14（2026-09-24）：内存 `sessions` Map 只与"本进程写操作"同步，对**跨进程/跨实例**
   * 的软删除（rename 到 `.trash`）一无所知 ⇒ 会把幽灵会话当有效返回（实测 `current` /
   * `list` / 详情三个端点同时中招）。故读取前必须回查磁盘目录。
   */
  private isSessionDirPresent(sessionId: string): boolean {
    for (const root of [this.basePath, ...this.legacyRoots]) {
      try {
        if (existsSync(sessionDir(root, sessionId))) return true;
      } catch {
        // sessionDir 对路径越界 id 抛错 ⇒ 该 id 非法，视为不存在
      }
    }
    return false;
  }

  /**
   * 从内存摘除会话（含消息与计数）并记入 `deletedSessionIds` 拦截后续落盘——
   * 磁盘目录已消失（跨进程软删除）时自愈用，防止后续写入 mkdir 出"幽灵复活"。
   */
  private forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.messages.delete(sessionId);
    this.messageCounts.delete(sessionId);
    this.partitionRootCache.delete(sessionId);
    this.deletedSessionIds.add(sessionId);
  }

  /**
   * 会话是否已被**外部进程**删除？（内存 `sessions` 含该 id、但磁盘目录已不存在）
   *
   * TB-14（2026-09-24）：`deletedSessionIds` 只覆盖"**本进程**删除过的"会话，对跨进程/
   * 跨实例的软删除一无所知 ⇒ 写路径的 `fs.mkdir(recursive)` 会把目录**重建**（幽灵复活，
   * 实测：删除后 POST 一条消息即可复原 session.json/messages.jsonl）。本谓词用于写侧拦截。
   * 对 `createSession` **天然放行**（其 id 尚未入内存——createSession 已改为先落盘后入内存）。
   */
  private isExternallyDeleted(sessionId: string): boolean {
    return this.sessions.has(sessionId) && !this.isSessionDirPresent(sessionId);
  }

  async getSession(sessionId: string): Promise<UnifiedSession | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (!this.isSessionDirPresent(sessionId)) {
      logger.info(
        'getSession:内存命中但磁盘目录已不存在,摘除内存条目并按不存在返回',
        {
          sessionId,
        }
      );
      this.forgetSession(sessionId);
      return null;
    }
    return { ...session };
  }

  /**
   * L5：轻量 touch 会话活动时间戳并落盘（内存 Map 直改 + persistSession），
   * 免调用方先 getSession 再 updateSession 的双 IO 往返。
   * 会话不在内存 Map 时返回 false，由调用方回退原路径。
   */
  async touchSession(sessionId: string): Promise<boolean> {
    let touched = false;
    await this.enqueueWrite(sessionId, async () => {
      if (this.deletedSessionIds.has(sessionId)) return;
      const session = this.sessions.get(sessionId);
      if (!session) return;
      // TB-14（2026-09-24）：外部进程已删除 ⇒ 摘除内存条目并按"未命中"返回（调用方回退原路径）
      if (this.isExternallyDeleted(sessionId)) {
        logger.warn('touchSession:会话已被外部进程删除,摘除内存条目', {
          sessionId,
        });
        this.forgetSession(sessionId);
        return;
      }
      const now = Date.now();
      session.lastActivityAt = now;
      session.updatedAt = now;
      this.sessions.set(sessionId, session);
      await this.persistSession(session);
      touched = true;
    });
    return touched;
  }

  async updateSession(session: UnifiedSession): Promise<void> {
    // KB-SESSION-UPDATE-INTERCEPT（2026-08-29 专项审查）：与 persistMessageAppend 的
    // BUG-I 拦截对齐——已软删除会话的元数据更新若落盘，persistSession 的 mkdir
    // recursive 会在 .trash 外重建目录导致"幽灵复活"
    await this.enqueueWrite(session.id, async () => {
      if (this.deletedSessionIds.has(session.id)) {
        logger.warn('deleteSession:已删除会话的元数据更新被拦截', {
          sessionId: session.id,
        });
        return;
      }
      this.sessions.set(session.id, { ...session });
      await this.persistSession(session);
    });
  }

  /** 回收站扫描根（当前桶 + 历史分区 + 顶层旧布局） */
  private trashRoots(): string[] {
    return [
      ...new Set([
        this.basePath,
        ...this.legacyRoots,
        resolveLegacySessionsDir(),
      ]),
    ];
  }

  async listTrashSessions(): Promise<
    import('./UnifiedStorage.js').TrashSessionEntry[]
  > {
    const items: import('./UnifiedStorage.js').TrashSessionEntry[] = [];
    for (const root of this.trashRoots()) {
      const trashRoot = path.join(root, '.trash');
      let entries: Dirent[];
      try {
        entries = await fs.readdir(trashRoot, { withFileTypes: true });
      } catch {
        // @ignore-catch — 无 .trash 属正常路径
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const sep = entry.name.lastIndexOf('_');
        if (sep <= 0) continue;
        const sessionId = entry.name.slice(0, sep);
        const ts = Number(entry.name.slice(sep + 1));
        if (!ts || !Number.isFinite(ts)) continue;
        const dir = path.join(trashRoot, entry.name);
        let title: string | undefined;
        let messageCount: number | undefined;
        try {
          const raw = await fs.readFile(
            path.join(dir, 'session.json'),
            'utf-8'
          );
          const parsed = JSON.parse(raw) as {
            title?: unknown;
            metadata?: { messageCount?: unknown };
          };
          if (typeof parsed.title === 'string') title = parsed.title;
          if (typeof parsed.metadata?.messageCount === 'number') {
            messageCount = parsed.metadata.messageCount;
          }
        } catch {
          // @ignore-catch — 损坏/无元数据仍列出，恢复时再校验
        }
        items.push({
          trashId: entry.name,
          sessionId,
          deletedAt: ts,
          ...(title ? { title } : {}),
          ...(messageCount !== undefined ? { messageCount } : {}),
        });
      }
    }
    return items.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  async restoreTrashSession(
    sessionId: string,
    trashId?: string
  ): Promise<import('./UnifiedStorage.js').RestoreTrashResult> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      return { ok: false, sessionId, reason: 'invalid' };
    }
    if (trashId !== undefined) {
      const prefix = `${sessionId}_`;
      const suffix = trashId.startsWith(prefix)
        ? trashId.slice(prefix.length)
        : '';
      if (!trashId.startsWith(prefix) || !/^\d+$/.test(suffix)) {
        return { ok: false, sessionId, reason: 'invalid' };
      }
    }
    const targetDir = sessionDir(this.basePath, sessionId);
    if (existsSync(targetDir)) {
      return { ok: false, sessionId, reason: 'already_exists' };
    }
    const candidates: Array<{ dir: string; ts: number }> = [];
    for (const root of this.trashRoots()) {
      const trashRoot = path.join(root, '.trash');
      let entries: Dirent[];
      try {
        entries = await fs.readdir(trashRoot, { withFileTypes: true });
      } catch {
        // @ignore-catch — 无 .trash 属正常路径
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const prefix = `${sessionId}_`;
        if (!entry.name.startsWith(prefix)) continue;
        if (trashId !== undefined && entry.name !== trashId) continue;
        const ts = Number(entry.name.slice(prefix.length));
        if (!Number.isFinite(ts) || ts <= 0) continue;
        candidates.push({ dir: path.join(trashRoot, entry.name), ts });
      }
    }
    candidates.sort((a, b) => b.ts - a.ts);
    if (candidates.length === 0) {
      return { ok: false, sessionId, reason: 'not_found' };
    }
    const source = candidates[0].dir;
    if (!existsSync(path.join(source, 'session.json'))) {
      return { ok: false, sessionId, reason: 'invalid' };
    }
    try {
      await fs.mkdir(path.dirname(targetDir), { recursive: true });
      await fs.rename(source, targetDir);
      const parsed = JSON.parse(
        await fs.readFile(path.join(targetDir, 'session.json'), 'utf-8')
      ) as UnifiedSession;
      this.sessions.set(sessionId, parsed);
      this.messages.delete(sessionId);
      this.messageCounts.delete(sessionId);
      this.partitionRootCache.delete(sessionId);
      this.deletedSessionIds.delete(sessionId);
      return { ok: true, sessionId };
    } catch (err) {
      void handleError(err, {
        module: 'session:storage',
        action: 'restoreTrashSession',
        context: { sessionId },
      });
      return { ok: false, sessionId, reason: 'invalid' };
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    logger.debug('deleteSession:新链 FileSystemUnifiedStorage 软删除', {
      sessionId,
    });

    // P1-3（2026-12-22）：删除与同会话写入共用写队列（排空在途写），且**先完成磁盘
    // 软删、再清内存**；磁盘失败如实上抛并回滚拦写标记，内存态保持原样可重试。
    // 拦写标记在 rename 之前置位（P2-3）：删除期间及成功后，滞后落盘不得重建目录。
    await this.enqueueWrite(sessionId, async () => {
      this.deletedSessionIds.add(sessionId);
      const moved: Array<{ root: string; trashDir: string }> = [];
      try {
        // A（2026-09-26）：从**实体所在分区**移入该分区自己的 `.trash`（读/写/删同分区）
        const root = this.rootFor(sessionId);
        const movedRoot = await this.moveSessionDirToTrash(root, sessionId);
        if (movedRoot) moved.push({ root, trashDir: movedRoot });

        // A2（2026-11-25，真机 `session_mwpj4amge75a67ec4f`）：同一 id 在其它分区还留有副本
        // （分区漂移时代写出的"只有 session.json"半份目录）⇒ 一并软删。否则用户删除后，
        // 重启期 `loadAllSessions` 会把残留副本当会话列出 ⇒ 出现"点开无消息"的幽灵会话。
        for (const partition of new Set([this.basePath, ...this.legacyRoots])) {
          if (partition === root) continue;
          let present = false;
          try {
            present = existsSync(sessionDir(partition, sessionId));
          } catch {
            // sessionDir 对路径越界 id 抛错 ⇒ 该分区无合法副本
          }
          if (!present) continue;
          logger.info(
            'deleteSession:清理同一会话在其它分区的残留副本（分区漂移产物）',
            { sessionId, partition }
          );
          const movedPartition = await this.moveSessionDirToTrash(
            partition,
            sessionId
          );
          if (movedPartition) {
            moved.push({ root: partition, trashDir: movedPartition });
          }
        }
      } catch (err) {
        // I3：多分区部分已移走时必须还原，否则内存态仍声称会话在原分区但磁盘实体已进 .trash
        for (const item of moved.reverse()) {
          try {
            await fs.rename(item.trashDir, sessionDir(item.root, sessionId));
          } catch (restoreErr) {
            void handleError(restoreErr, {
              module: 'session:storage',
              action: 'deleteSession:restoreAfterPartialMove',
            });
          }
        }
        // 失败回滚：内存态与后续写入保持可用（可重试删除）
        this.deletedSessionIds.delete(sessionId);
        throw err;
      }

      this.sessions.delete(sessionId);
      this.messages.delete(sessionId);
      // H6：软删除同步清理消息计数
      this.messageCounts.delete(sessionId);
      this.partitionRootCache.delete(sessionId);
    });
  }

  /**
   * 把会话目录软删进**指定分区**自己的 `.trash`（P1 第10条：rename 而非物理删除，误删可恢复，
   * 与 `SessionPruner` / `Supervisor` 的"不物理删除"策略一致；TTL 自动清理见 `purgeExpiredTrash`）。
   */
  private async moveSessionDirToTrash(
    root: string,
    sessionId: string
  ): Promise<string | null> {
    const dir = sessionDir(root, sessionId);
    try {
      const trashDir = path.join(root, '.trash', `${sessionId}_${Date.now()}`);
      await fs.mkdir(path.dirname(trashDir), { recursive: true });
      await renameToTrashWithRetry(dir, trashDir);
      return trashDir;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // 目标不存在（会话目录可能已物理删除/损坏隔离）⇒ 幂等忽略
        return null;
      }
      // P1-3：磁盘软删失败不得吞错（否则上层返回成功、重启后会话复活）
      void handleError(err, {
        module: 'session:storage',
        action: 'deleteSession',
      });
      throw err;
    }
  }

  /**
   * 2026-11-09：**批量存在性快照** —— 每个分区根枚举一次 `readdir`，取代逐会话 `existsSync`。
   *
   * `listSessions` 原先对每个会话调用 `isSessionDirPresent`（每个根 1 次 `existsSync`；
   * 真机会话 191 个、根 2 个 ⇒ 每次列表约 380 次系统调用），而前端每 ~4s 轮询一次列表。
   * 会话目录是分区的**直接子目录**（`sessionDir()` = `resolve(root, id)`），故可枚举一次建集合，
   * 再 O(1) 判定。
   *
   * @returns 各根直接子目录名集合；根不存在 ⇒ 跳过（等价 `existsSync=false`）；
   *          其余枚举错误 ⇒ 返回 null，调用方退回逐 id 回查（不因权限/瞬时错误误判会话丢失）。
   */
  private existingSessionDirNames(): Set<string> | null {
    const names = new Set<string>();
    for (const root of [this.basePath, ...this.legacyRoots]) {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory()) names.add(entry.name);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return null;
      }
    }
    return names;
  }

  async listSessions(filter?: SessionFilter): Promise<UnifiedSession[]> {
    // TB-14（2026-09-24）：同 getSession——列表也必须回查磁盘目录，否则跨进程软删除的
    // 会话仍会被列出（实测复验第 5 步：删除后 list 仍含该 id）。
    // 2026-11-09：回查改为**批量目录快照**（每根一次 readdir），不再逐会话 existsSync。
    const presentNames = this.existingSessionDirNames();
    const result: UnifiedSession[] = [];
    for (const session of this.sessions.values()) {
      const present = presentNames
        ? presentNames.has(session.id)
        : this.isSessionDirPresent(session.id);
      if (!present) {
        logger.info('listSessions:磁盘目录已不存在,摘除内存条目', {
          sessionId: session.id,
        });
        this.forgetSession(session.id);
        continue;
      }
      if (filter && !matchesFilter(session, filter)) continue;
      result.push({ ...session });
    }
    return result;
  }

  async searchSessions(query: string): Promise<UnifiedSession[]> {
    const q = query.toLowerCase();
    // TB-14（2026-09-24）：同 getSession/listSessions——搜索也必须回查磁盘目录，
    // 否则跨进程/跨实例软删除的幽灵会话仍会出现在搜索结果里。
    const result: UnifiedSession[] = [];
    for (const session of this.sessions.values()) {
      if (!this.isSessionDirPresent(session.id)) {
        logger.info('searchSessions:磁盘目录已不存在,摘除内存条目', {
          sessionId: session.id,
        });
        this.forgetSession(session.id);
        continue;
      }
      if (
        (session.title && session.title.toLowerCase().includes(q)) ||
        session.id.toLowerCase().includes(q)
      ) {
        result.push({ ...session });
      }
    }
    return result;
  }

  async addMessage(sessionId: string, message: UnifiedMessage): Promise<void> {
    // P1-3：按需加载（保证内存中有该会话消息数组）
    await this.ensureMessagesLoaded(sessionId);
    return this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId) ?? [];
      // N-51 写入侧（2026-09-20）：**同 id 重复投递 ⇒ 按"后写覆盖"替换，不再 push**。
      // 内存消息列表"id 唯一"是既有不变式（`loadMessages` 由 Map 保证）；写入侧原先不保证，
      // 一旦上游重发/双写（前端 outbox 重发、双落盘路径等），同 id 会在**内存数组**中出现两项，
      // 而 `ensureMessagesLoaded` 见内存已有该会话便不再重载 ⇒ 重复会一直外溢到接口与 UI
      //（React key 冲突 / 渲染两次 —— 即 N-51 记录的症状）。
      const idx = msgs.findIndex((m) => m.id === message.id);
      const isDuplicate = idx !== -1;
      const prevJson = isDuplicate ? JSON.stringify(msgs[idx]) : '';
      if (isDuplicate) {
        msgs[idx] = { ...message };
      } else {
        msgs.push({ ...message });
      }
      this.messages.set(sessionId, msgs);
      // H6：写路径增量更新消息计数（重复投递不计入）
      if (!isDuplicate) {
        this.messageCounts.set(
          sessionId,
          (this.messageCounts.get(sessionId) ?? 0) + 1
        );
      }
      // 同 id 且内容无变化 ⇒ 不追加（与 updateMessage 同一判据，避免写冗余行）
      if (isDuplicate && prevJson === JSON.stringify(message)) {
        logger.debug('addMessage: 同 id 且内容无变化，跳过追加（N-51）', {
          sessionId,
          messageId: message.id,
          storedCount: msgs.length,
        });
        return;
      }
      await this.persistMessageAppend(sessionId, message);
      // 2026-11-18：同 id 的再次整行追加（上游重发/双写）同样计入单消息重复预算
      if (isDuplicate) {
        this.trackDuplicateAppend(
          sessionId,
          message.id,
          Buffer.byteLength(JSON.stringify(message), 'utf-8')
        );
      }
      // P1-5：写后同步用户面计数（仅在变化时落盘 session.json）
      await this.syncConversationCounts(sessionId);
    });
  }

  async getMessages(
    sessionId: string,
    options?: UnifiedMessageQueryOptions
  ): Promise<UnifiedMessage[]> {
    // P1-3：按需加载（懒加载会话消息）
    await this.ensureMessagesLoaded(
      sessionId,
      options?.skipMissingReconciliation === true
    );
    const msgs = this.messages.get(sessionId) ?? [];
    let result = msgs.map((m) => ({ ...m }));
    // P1-13 修复：此前仅处理 limit，startDate/endDate/offset/types/roles/parentUuid 被静默吞掉
    if (options?.startDate !== undefined) {
      result = result.filter((m) => m.timestamp >= options.startDate!);
    }
    if (options?.endDate !== undefined) {
      result = result.filter((m) => m.timestamp <= options.endDate!);
    }
    if (options?.types?.length) {
      const typeSet = new Set(options.types);
      result = result.filter((m) => typeSet.has(m.type));
    }
    if (options?.roles?.length) {
      const roleSet = new Set(options.roles);
      result = result.filter(
        (m) => m.role !== undefined && roleSet.has(m.role)
      );
    }
    if (options?.parentUuid !== undefined) {
      result = result.filter((m) => m.parentUuid === options.parentUuid);
    }
    // 分页语义（P1 修复）：offset 表示从最新一条往前跳过 N 条（聊天历史分页），
    // limit 表示取最近 N 条。二者组合：先按 offset 往前跳，再取末尾 limit 条。
    if (options?.offset) {
      result = result.slice(0, Math.max(0, result.length - options.offset));
    }
    // 保持原语义：limit 取最近 N 条（slice 负索引）
    if (options?.limit) {
      result = result.slice(-options.limit);
    }
    return result;
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    message: UnifiedMessage
  ): Promise<void> {
    enterPhase('session:updateMessage');
    try {
      // P1-3：按需加载
      await this.ensureMessagesLoaded(sessionId);
      return this.enqueueWrite(sessionId, async () => {
        const msgs = this.messages.get(sessionId);
        if (!msgs) return;
        let idx = msgs.findIndex((m) => m.id === messageId);
        // P1 加固（2026-08-14）：调用方可能传错 id（如前端 UUID vs 后端 msg-xxx），
        // 原实现找不到时静默 return 导致 blocks 永不落盘。降级按消息自身 id 再查一次。
        if (idx === -1 && message.id && message.id !== messageId) {
          idx = msgs.findIndex((m) => m.id === message.id);
        }
        if (idx !== -1) {
          // N-51 写入侧（2026-09-20）：**内容无变化 ⇒ 跳过追加**。
          // 实测：同一 assistant 消息在 messages.jsonl 出现 4 行，其中**最后一行与前一行字节完全
          // 一致**（blocks 未变的重复 updateMessage）⇒ 纯冗余写放大（长会话下被 compact 放大）。
          // 语义不变：磁盘仍是"后写覆盖"，只是不再写无变化的行。
          const prevJson = JSON.stringify(msgs[idx]);
          msgs[idx] = { ...message };
          const nextJson = JSON.stringify(msgs[idx]);
          if (prevJson === nextJson) {
            logger.debug('updateMessage: 内容无变化，跳过追加（N-51）', {
              sessionId,
              messageId,
              storedId: msgs[idx].id,
              storedCount: msgs.length,
            });
            return;
          }
          // 增量写入方案（2026-08-14）：O(1) 追加替代全量重写 O(n)——
          // 长会话下每轮 blocks 保存不再重写整个 messages.jsonl。
          // loadMessages 已反向去重（后写覆盖），同 id 多行读取安全。
          const writeStart = Date.now();
          await this.persistMessageAppend(sessionId, msgs[idx]);
          // 2026-11-18：单消息重复快照字节记账（达预算即折叠为一行）
          this.trackDuplicateAppend(
            sessionId,
            msgs[idx].id,
            Buffer.byteLength(nextJson, 'utf-8')
          );
          // P1-5：角色/内容变更可能改变计数（如 role 校正）⇒ 同步一次
          await this.syncConversationCounts(sessionId);
          const writeElapsedMs = Date.now() - writeStart;
          // 定期 compact（第 6/7 条改造）：追加次数或累计体积达阈值即触发，异步化——
          // fire-and-forget 入写队列后台重写（enqueueCompact），不再阻塞 updateMessage。
          // P0-1：计数为 per-session（原全局计数会让活跃会话触发所有会话的 compact）。
          const appendCount = (this.appendCounts.get(sessionId) ?? 0) + 1;
          const appendBytes =
            (this.appendBytes.get(sessionId) ?? 0) +
            Buffer.byteLength(nextJson, 'utf-8');
          const interval =
            this.config.appendRewriteInterval ??
            DEFAULT_APPEND_REWRITE_INTERVAL;
          const bytesThreshold =
            this.config.appendRewriteBytes ?? DEFAULT_APPEND_REWRITE_BYTES;
          if (appendCount >= interval || appendBytes >= bytesThreshold) {
            this.appendCounts.set(sessionId, 0);
            this.appendBytes.set(sessionId, 0);
            logger.info('updateMessage: compact 触发（异步入队）', {
              sessionId,
              reason: 'append_count_or_bytes_reached',
              appendCount,
              appendBytes,
              interval,
              bytesThreshold,
              hitPath:
                msgs[idx].id === messageId
                  ? 'direct'
                  : 'fallback_by_message_id',
              updatedMessageId: message.id,
            });
            this.enqueueCompact(sessionId);
          } else {
            this.appendCounts.set(sessionId, appendCount);
            this.appendBytes.set(sessionId, appendBytes);
          }
          // 排查日志：storage 层增量落盘（直接命中 vs 降级按 message.id 命中）
          logger.debug('updateMessage: blocks 增量落盘', {
            sessionId,
            hitPath:
              msgs[idx].id === messageId ? 'direct' : 'fallback_by_message_id',
            storedId: msgs[idx].id,
            requestedId: messageId,
            writeElapsedMs,
            storedCount: msgs.length,
          });
        } else {
          // 仍找不到：记录日志避免静默丢失（消息可能尚未在 storage 中创建）
          logger.warn('updateMessage: 未找到目标消息，更新被丢弃', {
            sessionId,
            messageId,
            fallbackId: message.id,
            storedCount: msgs.length,
          });
        }
      });
    } finally {
      exitPhase('session:updateMessage');
    }
  }

  async deleteMessage(sessionId: string, messageId: string): Promise<void> {
    // P1-3：按需加载
    await this.ensureMessagesLoaded(sessionId);
    return this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId);
      if (!msgs) return;
      const filtered = msgs.filter((m) => m.id !== messageId);
      this.messages.set(sessionId, filtered);
      // H6：删除后按内存实况校准计数
      this.messageCounts.set(sessionId, filtered.length);
      await this.persistMessagesRewrite(sessionId, filtered);
      // P1-5：删除后同步用户面计数
      await this.syncConversationCounts(sessionId);
    });
  }

  async searchMessages(
    sessionId: string,
    query: string
  ): Promise<UnifiedMessage[]> {
    // P1-3：按需加载
    await this.ensureMessagesLoaded(sessionId);
    const q = query.toLowerCase();
    const msgs = this.messages.get(sessionId) ?? [];
    return msgs
      .filter(
        (m) =>
          (typeof m.content === 'string' &&
            m.content.toLowerCase().includes(q)) ||
          m.id.toLowerCase().includes(q)
      )
      .map((m) => ({ ...m }));
  }

  async addMessages(
    sessionId: string,
    messages: UnifiedMessage[]
  ): Promise<void> {
    // KB-SESSION-BATCH-INTERCEPT（2026-08-29 专项审查）：与 persistMessageAppend 的
    // BUG-I 拦截对齐——批量追加此前自写 append 绕过拦截，已删除会话落盘会"幽灵复活"
    if (this.deletedSessionIds.has(sessionId)) {
      logger.warn('deleteSession:已删除会话的批量消息落盘被拦截', {
        sessionId,
        messageCount: messages.length,
      });
      return;
    }
    // P1-3：按需加载
    await this.ensureMessagesLoaded(sessionId);
    return this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId) ?? [];
      // N-51 写入侧（2026-09-20）：批量同样按 id 收敛 —— 同 id 按"后写覆盖"替换（不 push）、
      // 内容无变化的条目不再写盘，避免冗余行（判据与 addMessage / updateMessage 一致）。
      const toAppend: UnifiedMessage[] = [];
      let addedCount = 0;
      for (const m of messages) {
        const idx = msgs.findIndex((x) => x.id === m.id);
        if (idx === -1) {
          msgs.push({ ...m });
          addedCount++;
          toAppend.push(m);
          continue;
        }
        const prevJson = JSON.stringify(msgs[idx]);
        msgs[idx] = { ...m };
        if (prevJson !== JSON.stringify(m)) toAppend.push(m);
      }
      this.messages.set(sessionId, msgs);
      // H6：批量追加增量更新消息计数（仅新增消息计入）
      if (addedCount > 0) {
        this.messageCounts.set(
          sessionId,
          (this.messageCounts.get(sessionId) ?? 0) + addedCount
        );
      }
      if (toAppend.length === 0) {
        logger.debug(
          'addMessages: 无可写内容（同 id 且无变化），跳过落盘（N-51）',
          {
            sessionId,
            inputCount: messages.length,
            storedCount: msgs.length,
          }
        );
        return;
      }

      const data = toAppend.map((m) => JSON.stringify(m)).join('\n') + '\n';
      const root = this.rootFor(sessionId); // A：批量追加与实体同分区
      const dir = sessionDir(root, sessionId);
      await fs.mkdir(dir, { recursive: true });
      await this.writer.append(messagesFilePath(root, sessionId), data);
      // P1-5：批量追加后同步用户面计数
      await this.syncConversationCounts(sessionId);
    });
  }

  async deleteMessages(sessionId: string, messageIds: string[]): Promise<void> {
    // P1-3：按需加载
    await this.ensureMessagesLoaded(sessionId);
    return this.enqueueWrite(sessionId, async () => {
      const msgs = this.messages.get(sessionId);
      if (!msgs) return;
      const idSet = new Set(messageIds);
      const filtered = msgs.filter((m) => !idSet.has(m.id));
      this.messages.set(sessionId, filtered);
      // H6：批量删除后按内存实况校准计数
      this.messageCounts.set(sessionId, filtered.length);
      await this.persistMessagesRewrite(sessionId, filtered);
      // P1-5：删除后同步用户面计数
      await this.syncConversationCounts(sessionId);
    });
  }

  async getSessionStats(sessionId?: string): Promise<SessionStats> {
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      // TB-14（2026-09-24）：统计也须回查磁盘——否则已被外部进程软删除的会话仍被计入
      //（幽灵）。与 getSession 同口径：失效则摘除内存条目。
      if (session && this.isExternallyDeleted(sessionId)) {
        logger.info('getSessionStats:磁盘目录已不存在,摘除内存条目', {
          sessionId,
        });
        this.forgetSession(sessionId);
      }
      if (!session || this.deletedSessionIds.has(sessionId)) {
        return {
          totalSessions: 0,
          activeSessions: 0,
          archivedSessions: 0,
          averageSessionDuration: 0,
          totalMessages: 0,
          sessions: [],
        };
      }
      // H6：读 per-session 计数零 IO（不触发热加载，避免 MESSAGE_CACHE_MAX 逐出风暴）
      const count = this.messageCounts.get(sessionId) ?? 0;
      return {
        totalSessions: 1,
        activeSessions: session.status === SessionStatus.ACTIVE ? 1 : 0,
        archivedSessions: session.status === SessionStatus.ARCHIVED ? 1 : 0,
        averageSessionDuration: 0,
        totalMessages: count,
        sessions: [session.id],
      };
    }

    let totalMessages = 0;
    // H6：统计接口零 IO——直接累加 per-session 计数，不再遍历 ensureMessagesLoaded
    let activeCount = 0;
    let archivedCount = 0;
    // TB-14（2026-09-24）：同 getSession/listSessions——全量统计前回查磁盘，跳过并摘除幽灵
    for (const id of [...this.sessions.keys()]) {
      if (this.isExternallyDeleted(id)) {
        logger.info('getSessionStats:磁盘目录已不存在,摘除内存条目', {
          sessionId: id,
        });
        this.forgetSession(id);
        continue;
      }
      totalMessages += this.messageCounts.get(id) ?? 0;
      const s = this.sessions.get(id);
      if (s?.status === SessionStatus.ACTIVE) activeCount++;
      else if (s?.status === SessionStatus.ARCHIVED) archivedCount++;
    }

    return {
      totalSessions: this.sessions.size,
      activeSessions: activeCount,
      archivedSessions: archivedCount,
      averageSessionDuration: 0,
      totalMessages,
      sessions: Array.from(this.sessions.keys()),
    };
  }

  async getSessionMessageCount(sessionId: string): Promise<number> {
    // H6：读 per-session 计数零 IO（不触发热加载）
    // TB-14（2026-09-24）：同 getSession——磁盘目录已消失则摘除并返回 0（不再返回陈旧计数）
    if (this.isExternallyDeleted(sessionId)) {
      logger.info('getSessionMessageCount:磁盘目录已不存在,摘除内存条目', {
        sessionId,
      });
      this.forgetSession(sessionId);
      return 0;
    }
    return this.messageCounts.get(sessionId) ?? 0;
  }

  async beginTransaction(): Promise<Transaction> {
    return {
      commit: async () => {},
      rollback: async () => {},
    };
  }

  sessionIdExists(sessionId: string): Promise<boolean> {
    return Promise.resolve(this.sessions.has(sessionId));
  }

  getStorageInfo(): StorageConfig {
    return { ...this.config };
  }
}

// 注（2026-09-20）：本模块**不再**在顶层调用 `registerStorage()` —— 注册已收敛到
// `StorageFactory`（单一注册中枢），以消除"存储实现 ↔ 工厂"的循环导入（TDZ 根因）。
