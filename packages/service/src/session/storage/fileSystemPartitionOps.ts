/**
 * FileSystemUnifiedStorage 分区分裂合并与分区扫描（P2 切片 22 / issue #1701 自 FileSystemUnifiedStorage.ts 抽出）
 */
import fs from 'fs/promises';
import { constants as fsConstants, existsSync } from 'fs';
import type { Dirent } from 'fs';
import path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { UnifiedSession } from '../types/UnifiedSession.js';

const logger = getLogger('session:storage:FileSystemUnifiedStorage');

export interface PartitionStorageHost {
  basePath: string;
  legacyRoots: string[];
  sessions: Map<string, UnifiedSession>;
  partitionRootCache: {
    get(key: string): string | undefined;
    set(key: string, value: string): unknown;
  };
  sessionDir(basePath: string, sessionId: string): string;
  sessionFilePath(basePath: string, sessionId: string): string;
  partitionRootOf(sessionId: string): string | null;
  hasMessagePayload(root: string, sessionId: string): boolean;
  moveSessionDirToTrash(root: string, sessionId: string): Promise<string | null>;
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
export function shouldReplaceLoadedCopy(
  host: PartitionStorageHost,
  sessionId: string,
  existing: UnifiedSession,
  incoming: UnifiedSession,
  incomingRoot: string
): boolean {
  const existingRoot = host.partitionRootCache.get(sessionId);
  const incomingHasMessages = host.hasMessagePayload(incomingRoot, sessionId);
  const existingHasMessages = existingRoot
    ? host.hasMessagePayload(existingRoot, sessionId)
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
export async function consolidateDuplicatePartitions(
  host: PartitionStorageHost
): Promise<void> {
  const roots = [...new Set([host.basePath, ...host.legacyRoots])];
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
    const keeperRoot = host.partitionRootOf(sessionId);
    if (!keeperRoot) continue;
    const copied: string[] = [];
    for (const donorRoot of ownerRoots) {
      if (donorRoot === keeperRoot) continue;
      let donorPresent = false;
      try {
        donorPresent = existsSync(host.sessionDir(donorRoot, sessionId));
      } catch {
        // sessionDir 对路径越界 id 抛错 ⇒ 该目录名非法，跳过
      }
      // 另一个实例（多网关并行初始化）可能已合并 ⇒ 静默跳过，避免 ENOENT 噪音
      if (!donorPresent) continue;
      // 安全闸（2026-11-25）：**两侧都有消息载荷** = 真实双份数据，不做自动合并/删除
      // （拼接消息与事件无法保证顺序一致）⇒ 只告警，留待人工确认。
      if (host.hasMessagePayload(donorRoot, sessionId)) {
        logger.warn('分区分裂：两侧均有消息载荷，保留双份不自动合并', {
          sessionId,
          keeperRoot,
          donorRoot,
        });
        continue;
      }
      copied.push(
        ...(await mergeSessionArtifacts(host, 
          sessionId,
          keeperRoot,
          donorRoot
        ))
      );
      await host.moveSessionDirToTrash(donorRoot, sessionId);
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
export async function mergeSessionArtifacts(
  host: PartitionStorageHost,
  sessionId: string,
  keeperRoot: string,
  donorRoot: string
): Promise<string[]> {
  const keeperDir = host.sessionDir(keeperRoot, sessionId);
  const donorDir = host.sessionDir(donorRoot, sessionId);
  let names: string[];
  try {
    names = await fs.readdir(donorDir);
  } catch {
    // @ignore-catch 残留目录已消失 ⇒ 无可合并
    return [];
  }

  const keeperHasEvents = await hasNonEmptyFile(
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
      !(await shouldCopyArtifact(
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
async function shouldCopyArtifact(
  keeperPath: string,
  donorPath: string
): Promise<boolean> {
  const donor = await fileSize(donorPath);
  if (donor <= 0) return false;
  return (await fileSize(keeperPath)) === 0;
}

async function fileSize(filePath: string): Promise<number> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() ? stat.size : -1;
  } catch {
    // @ignore-catch 文件不存在 ⇒ 0（按"缺失"处理，可被补入）
    return 0;
  }
}

async function hasNonEmptyFile(filePath: string): Promise<boolean> {
  return (await fileSize(filePath)) > 0;
}

/**
 * P0'：扫描单个分区目录，加载各 session_* 目录内的 session.json 到内存。
 * 返回与该会话已加载条目发生 id 冲突的条数（由 loadAllSessions 聚合计数）。
 */
export async function scanPartition(
  host: PartitionStorageHost,
  root: string
): Promise<number> {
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
    const filePath = host.sessionFilePath(root, sessionId);
    try {
      const data = await fs.readFile(filePath, 'utf-8');
      const session: UnifiedSession = JSON.parse(data);
      const existing = host.sessions.get(sessionId);
      if (existing) {
        conflicts++;
        if (!shouldReplaceLoadedCopy(host, sessionId, existing, session, root))
          continue;
      }
      host.sessions.set(sessionId, session);
      // 记录元数据来源分区：写路径经 `partitionRootOf` 命中该缓存 ⇒ "读到的副本 = 写入的副本"
      host.partitionRootCache.set(sessionId, root);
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
        await fs.rename(host.sessionDir(root, sessionId), corruptDir);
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
