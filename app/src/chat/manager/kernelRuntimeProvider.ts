/**
 * 新内核运行时生产提供器（v0.5.0 起唯一事实源）。
 *
 * 双轨金丝雀策略已退休：运行时无条件走 `session-kernel` 事件日志；
 * 旧会话由启动期一次性单向迁移（带备份）升级为 v2 events.jsonl。
 *
 * 目录约定：
 * - 内核事件根：`<dataDir>/session-kernel`
 * - 旧链：`<dataDir>/sessions/<worktreeHash>/<sessionId>`（仅启动迁移输入）
 */
import { existsSync, readdirSync } from 'fs';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat as fsStat,
  writeFile,
} from 'fs/promises';
import { join } from 'path';
import {
  resolveScopedDataDir,
  resolveWorktreeHash,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { CacheService } from '@openliri/infra/cache/CacheService';
import {
  KernelSessionRuntime,
  ServerLiveTurnProjection,
  SessionMessageSnapshotStore,
  SessionNotFoundError,
  SessionStatus,
  type LiteSessionSummary,
  type LiveTurnSnapshot,
  type SessionGatewayKernelRead,
  type SessionObservation,
  type SessionObservationMeta,
  type SessionStats,
  type UnifiedSession,
} from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import {
  JsonlSessionPersistence,
  kernelSessionDirPath,
} from '@modules/session/kernel/JsonlSessionPersistence';
import {
  extractSessionProjectionOverlayFromEvents,
  mergeSessionProjectionOverlays,
  readSessionProjectionOverlayFromMetadataFile,
  type SessionProjectionOverlay,
} from '@modules/session/kernel/SessionMessageProjectionOverlay';
import {
  projectKernelSessionById,
  searchKernelSessionList,
} from '@modules/session/kernel/SessionCatalogProjection';
import { searchKernelMessages } from '@modules/session/kernel/SessionMessageSearchProjection';
import { seedKernelFork } from '@modules/session/kernel/SessionFork';
import type {
  SessionGatewayKernelFork,
  SessionGatewayKernelProjection,
} from '@modules/session';

import {
  createKernelStreamAppend,
  flushKernelDurability as flushKernelRuntimeDurability,
} from './kernelStreamAppend';
import { registerCloseHandler } from '../lifecycle/shutdownHooks';
import type { ScopedStreamAppend } from './sessionExecutionScope';
import {
  deriveKernelMessages,
  type KernelSessionReadHook,
} from './kernelStreamRead';

export const KERNEL_SESSIONS_DIR_NAME = 'session-kernel';
const KERNEL_TRASH_DIR_NAME = '.trash';
const KERNEL_TRASH_PREFIX = 'trash_';
const KERNEL_LITE_INDEX_FILE = 'lite-sessions.v1.json';

interface KernelLiteIndexEntry {
  signature: string;
  summary: LiteSessionSummary;
}

function toLiteSessionSummary(session: UnifiedSession): LiteSessionSummary {
  // #2860：lite 列表补齐作用域/归档/分区/已读字段，避免内核会话过滤失效
  const meta = (session.metadata ?? {}) as Record<string, unknown>;
  const str = (key: string): string | undefined =>
    typeof meta[key] === 'string' ? (meta[key] as string) : undefined;
  const moduleType = str('moduleType');
  const projectId = str('projectId');
  const workspaceId = str('workspaceId');
  const archivedAt = str('archivedAt');
  const section = str('section');
  const lastReadAt =
    typeof meta.lastReadAt === 'number' && Number.isFinite(meta.lastReadAt)
      ? meta.lastReadAt
      : undefined;
  return {
    id: session.id,
    ...(session.title !== undefined ? { title: session.title } : {}),
    status: String(session.status),
    updatedAt: new Date(session.updatedAt).toISOString(),
    ...(moduleType ? { moduleType } : {}),
    ...(projectId ? { projectId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(archivedAt ? { archivedAt } : {}),
    ...(section ? { section } : {}),
    ...(lastReadAt !== undefined ? { lastReadAt } : {}),
  };
}
/** #2903：内核回收站条目 TTL（与旧链回收站 7 天口径一致） */
export const KERNEL_TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const logger = getLogger('chat:kernelRuntimeProvider');

import {
  appendProjectionEventImpl,
  readProjectionOverlayImpl,
  readEventsForForkImpl,
  readSessionEventsForKernelImpl,
  deleteForkSessionImpl,
  type KernelProjectionHost,
  type KernelSessionRecoveryReport,
} from './kernelProjectionOps';
export type { KernelSessionRecoveryReport } from './kernelProjectionOps';
export interface KernelRuntimeProviderOptions {
  /** 默认 resolveScopedDataDir()（测试可注入） */
  dataDir?: string;
  /** 默认 resolveWorktreeHash()（测试可注入） */
  worktreeHash?: string;
  /** 是否在 runtime 首次构造时注册进程关闭钩子（生产装配 true） */
  registerShutdown?: boolean;
}

export class KernelRuntimeProvider {
  private cachedKey = '';
  private cachedAppend: ScopedStreamAppend | null = null;
  private cachedRead: KernelSessionReadHook | null = null;
  private kernelPort: JsonlSessionPersistence | null = null;
  private runtime: KernelSessionRuntime | null = null;
  private shutdownRegistered = false;
  private sessionByIdCache = new CacheService<{
    key: string;
    session: UnifiedSession;
  }>({ maxSize: 64, defaultTTL: 0, enableAutoCleanup: false });
  private projectionOverlayCache = new CacheService<{
    key: string;
    overlay: SessionProjectionOverlay | null;
  }>({ maxSize: 128, defaultTTL: 0, enableAutoCleanup: false });

  constructor(private readonly options: KernelRuntimeProviderOptions = {}) {}

  private resolveContext(): { dataDir: string; hash: string; key: string } {
    const dataDir = this.options.dataDir ?? resolveScopedDataDir();
    const hash = this.options.worktreeHash ?? resolveWorktreeHash();
    return { dataDir, hash, key: `${dataDir}|${hash}` };
  }

  async flushKernelDurability(sessionId: string): Promise<void> {
    if (!this.runtime) return;
    await flushKernelRuntimeDurability(this.runtime, sessionId);
  }

  /**
   * identity-only 读取切面：只返回 generation/lastSeq/eventCount/eventRevision，
   * 不解析完整 projection snapshot（surface/messages），供 stats/search/outline 等使用。
   */
  async observeSessionMeta(
    sessionId: string
  ): Promise<SessionObservationMeta | null> {
    if (!this.getKernelStreamAppend() || !this.runtime) return null;
    try {
      return await this.runtime.observeMeta(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  private buildLiveTurnSnapshot(events: LiriEvent[]): LiveTurnSnapshot | null {
    let lastTurnStart = -1;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i].type === 'turn/start') {
        lastTurnStart = i;
        break;
      }
    }
    const live = new ServerLiveTurnProjection();
    if (lastTurnStart >= 0) {
      for (let i = lastTurnStart; i < events.length; i += 1) {
        live.observeEvent(events[i]);
      }
    }
    return live.snapshot();
  }

  /**
   * 轻量读取切面：identity meta + liveTurnSnapshot，不解析完整 surface 快照。
   * 供 HTTP /observation?meta=1（客户端 follow/详情面板只消费 identity 与 live 状态）。
   */
  async observeSessionLite(sessionId: string): Promise<{
    observation: SessionObservationMeta;
    liveTurnSnapshot: LiveTurnSnapshot | null;
  } | null> {
    if (!this.getKernelStreamAppend() || !this.runtime) return null;
    try {
      const observation = await this.runtime.observeMeta(sessionId);
      const events = await this.runtime.readAllEvents(sessionId);
      return {
        observation,
        liveTurnSnapshot: this.buildLiveTurnSnapshot(events),
      };
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  /** 读取切面（Task 2）：observation + 当前未结束 turn 的有界 live 快照（只读） */
  async observeSession(sessionId: string): Promise<{
    observation: SessionObservation;
    liveTurnSnapshot: LiveTurnSnapshot | null;
  } | null> {
    if (!this.getKernelStreamAppend() || !this.runtime) return null;
    try {
      const observation = await this.runtime.observe(sessionId);
      const events = await this.runtime.readAllEvents(sessionId);
      return {
        observation,
        liveTurnSnapshot: this.buildLiveTurnSnapshot(events),
      };
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  getKernelStreamAppend(): ScopedStreamAppend | null {
    const { dataDir, key } = this.resolveContext();
    if (this.cachedKey === key && this.cachedAppend) {
      return this.cachedAppend;
    }

    const port = new JsonlSessionPersistence(
      join(dataDir, KERNEL_SESSIONS_DIR_NAME)
    );
    const runtime = new KernelSessionRuntime({
      port,
      projectionSnapshotRoot: join(dataDir, KERNEL_SESSIONS_DIR_NAME),
    });
    const append = createKernelStreamAppend(runtime);
    const readEventsForSession = async (sessionId: string) => {
      let events;
      try {
        events = await runtime.readAllEvents(sessionId);
      } catch (err) {
        if (err instanceof SessionNotFoundError) return null;
        throw err;
      }
      if (events.length === 0) return null;
      return events;
    };
    const MAX_KERNEL_MESSAGE_CACHE = 8;
    const messageCache = new Map<
      string,
      { key: string; messages: ReturnType<typeof deriveKernelMessages> }
    >();
    const read: KernelSessionReadHook = {
      isKernelSession: (sessionId) => this.isKernelSession(sessionId),
      readSessionEvents: readEventsForSession,
      readSessionGeneration: (sessionId) =>
        this.readSessionGeneration(sessionId),
      readSessionSizeBytes: (sessionId) => this.readSessionSizeBytes(sessionId),
      readSessionMessages: async (sessionId) => {
        const events = await readEventsForSession(sessionId);
        if (events === null) return null;
        const overlay = await this.readProjectionOverlay(sessionId);
        const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
        const key = `${events.length}:${lastSeq}:${overlay ? JSON.stringify(overlay) : ''}`;
        const cached = messageCache.get(sessionId);
        if (cached && cached.key === key) {
          // LRU touch：命中后移到最近使用端
          messageCache.delete(sessionId);
          messageCache.set(sessionId, cached);
          return cached.messages.map((message) => ({
            ...message,
            ...(Array.isArray(message.blocks)
              ? { blocks: message.blocks.map((block) => ({ ...block })) }
              : {}),
          }));
        }
        const derived = deriveKernelMessages(events, overlay);
        messageCache.delete(sessionId);
        messageCache.set(sessionId, { key, messages: derived });
        while (messageCache.size > MAX_KERNEL_MESSAGE_CACHE) {
          const oldest = messageCache.keys().next().value;
          if (oldest === undefined) break;
          messageCache.delete(oldest);
        }
        return derived;
      },
    };
    this.runtime = runtime;
    this.kernelPort = port;
    this.cachedAppend = append;
    this.cachedRead = read;
    this.cachedKey = key;
    if (this.options.registerShutdown && !this.shutdownRegistered) {
      this.shutdownRegistered = true;
      registerCloseHandler(() => this.close());
    }
    return append;
  }



  getKernelStreamRead(): KernelSessionReadHook | null {
    if (!this.getKernelStreamAppend()) return null;
    return this.cachedRead;
  }

  /** 读取内核会话存储代际（不存在/未启用返回 null，不抛错） */
  async readSessionGeneration(sessionId: string): Promise<number | null> {
    if (!this.kernelPort) return null;
    try {
      const stat = await this.kernelPort.stat(sessionId);
      return stat.generation;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  async readSessionSizeBytes(sessionId: string): Promise<number | null> {
    if (!this.kernelPort) return null;
    try {
      const stat = await this.kernelPort.stat(sessionId);
      return stat.sizeBytes ?? null;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return null;
      throw err;
    }
  }

  /**
   * 启动期恢复内核事实源中未闭合的 turn / 工具调用 / request（对齐 DSH
   * interruptedTurnClosers）：仅处理内核实际承载的会话，挂起轮由恢复规划跳过；
   * 单会话失败不阻断启动恢复循环。
   */
  async recoverKernelSessions(): Promise<KernelSessionRecoveryReport> {
    if (!this.getKernelStreamAppend() || !this.runtime || !this.kernelPort) {
      return { enabled: false, scanned: 0, recovered: 0, failures: 0 };
    }
    const runtime = this.runtime;
    const port = this.kernelPort;
    let sessions;
    try {
      sessions = await port.list();
    } catch (err) {
      logger.warn('kernel 启动恢复：列出内核会话失败（不阻断启动）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { enabled: true, scanned: 0, recovered: 0, failures: 1 };
    }
    let recovered = 0;
    let failures = 0;
    for (const summary of sessions) {
      const sessionId = summary.sessionId;
      try {
        const result = await runtime.recover(sessionId, {
          terminationReason: 'interrupted',
        });
        if (result.appended > 0) recovered += 1;
      } catch (err) {
        failures += 1;
        logger.warn('kernel 启动恢复：单会话恢复失败（不阻断启动）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (recovered > 0 || failures > 0) {
      logger.info('kernel 启动恢复完成', {
        scanned: sessions.length,
        recovered,
        failures,
      });
    }
    return { enabled: true, scanned: sessions.length, recovered, failures };
  }

  /** 该会话当前是否由新内核事实源承载（v0.5.0 起 events.jsonl 唯一事实源） */
  async isKernelSession(sessionId: string): Promise<boolean> {
    if (!this.getKernelStreamAppend() || !this.runtime) return false;
    try {
      const events = await this.runtime.readAllEvents(sessionId);
      return events.length > 0;
    } catch (err) {
      if (err instanceof SessionNotFoundError) return false;
      throw err;
    }
  }

  async seedForkSession(
    childId: string,
    events: readonly LiriEvent[],
    syntheticClosers: readonly import('@modules/session/kernel/SessionFork').KernelForkSyntheticCloser[] = [],
    postSeedEvents: readonly import('@modules/session/kernel/SessionFork').KernelForkPostSeedEvent[] = []
  ): Promise<{ ok: boolean; copied: number; error?: string }> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) {
      return { ok: false, copied: 0, error: 'kernel runtime not enabled' };
    }
    const result = await seedKernelFork(
      this.kernelPort,
      childId,
      events,
      syntheticClosers,
      postSeedEvents
    );
    return result;
  }

  /**
   * #2895：软删除内核承载会话的数据（移入内核回收站，保留策略标记），供会话回收站恢复。
   * 仅移动内核会话目录（含事件日志与消息快照）；legacy-only 会话无内核目录时幂等 no-op。
   */
  async trashKernelSession(sessionId: string): Promise<void> {
    const { dataDir } = this.resolveContext();
    const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
    if (this.runtime) {
      await this.runtime.releaseSession(sessionId);
    }
    this.sessionByIdCache.delete(sessionId);
    this.projectionOverlayCache.delete(sessionId);
    const source = kernelSessionDirPath(kernelRoot, sessionId);
    try {
      const st = await fsStat(source);
      if (!st.isDirectory()) {
        throw new Error(`kernel session path is not a directory: ${source}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    const trashRoot = join(kernelRoot, KERNEL_TRASH_DIR_NAME);
    await mkdir(trashRoot, { recursive: true });
    const encodedId = encodeURIComponent(sessionId);
    let ts = Date.now();
    let target = join(trashRoot, `${KERNEL_TRASH_PREFIX}${encodedId}_${ts}`);
    while (existsSync(target)) {
      ts += 1;
      target = join(trashRoot, `${KERNEL_TRASH_PREFIX}${encodedId}_${ts}`);
    }
    await rename(source, target);
    // #2903：顺带清理超过 7 天的内核回收站条目，防止 .trash 永久累积
    await this.purgeExpiredKernelTrash().catch((err) => {
      logger.warn('trashKernelSession:清理过期内核回收站失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * #2917：列出内核回收站条目，供网关与 legacy `.trash` 合并展示。
   * trashId 使用内核目录名，restoreKernelSession 按尾部时间戳即可精确恢复。
   */
  async listKernelTrashSessions(): Promise<
    import('@modules/session/storage/UnifiedStorage').TrashSessionEntry[]
  > {
    const { dataDir } = this.resolveContext();
    const trashRoot = join(
      dataDir,
      KERNEL_SESSIONS_DIR_NAME,
      KERNEL_TRASH_DIR_NAME
    );
    let names: string[];
    try {
      names = await readdir(trashRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const items: Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
    }> = [];
    for (const name of names) {
      if (!name.startsWith(KERNEL_TRASH_PREFIX)) continue;
      const rest = name.slice(KERNEL_TRASH_PREFIX.length);
      const sep = rest.lastIndexOf('_');
      if (sep <= 0) continue;
      const suffix = rest.slice(sep + 1);
      if (!/^\d+$/.test(suffix)) continue;
      const ts = Number(suffix);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(rest.slice(0, sep));
      } catch {
        // @ignore-catch — 无法解析的 trash 会话目录名跳过，不影响其余会话
        continue;
      }
      if (!sessionId) continue;
      items.push({ trashId: name, sessionId, deletedAt: ts });
    }
    return items.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  /**
   * #2903：清理超过 TTL（默认 7 天）的内核回收站条目，返回删除数量。
   * 以目录 mtime 判定；未过期条目保持可恢复。
   */
  async purgeExpiredKernelTrash(
    maxAgeMs: number = KERNEL_TRASH_TTL_MS,
    now: number = Date.now()
  ): Promise<number> {
    const { dataDir } = this.resolveContext();
    const trashRoot = join(
      dataDir,
      KERNEL_SESSIONS_DIR_NAME,
      KERNEL_TRASH_DIR_NAME
    );
    let entries: string[];
    try {
      entries = await readdir(trashRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }
    let removed = 0;
    for (const name of entries) {
      if (!name.startsWith(KERNEL_TRASH_PREFIX)) continue;
      const target = join(trashRoot, name);
      try {
        const st = await fsStat(target);
        if (now - st.mtimeMs <= maxAgeMs) continue;
        await rm(target, { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        logger.warn('purgeExpiredKernelTrash:清理条目失败', {
          name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (removed > 0) {
      logger.info('purgeExpiredKernelTrash:已清理过期内核回收站条目', {
        trashRoot,
        removed,
      });
    }
    return removed;
  }

  /**
   * #2895：从内核回收站恢复会话数据（按 legacy trashId 时间戳优先匹配，缺省恢复最新一份）。
   * 无内核回收站条目（legacy-only/旧软删）时返回 false，不影响 legacy 恢复。
   */
  async restoreKernelSession(
    sessionId: string,
    legacyTrashId?: string
  ): Promise<boolean> {
    const { dataDir } = this.resolveContext();
    const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
    if (this.runtime) {
      await this.runtime.releaseSession(sessionId);
    }
    this.sessionByIdCache.delete(sessionId);
    this.projectionOverlayCache.delete(sessionId);
    const target = kernelSessionDirPath(kernelRoot, sessionId);
    if (existsSync(target)) return true;
    const trashRoot = join(kernelRoot, KERNEL_TRASH_DIR_NAME);
    let entries: string[];
    try {
      entries = await readdir(trashRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    const prefix = `${KERNEL_TRASH_PREFIX}${encodeURIComponent(sessionId)}_`;
    const candidates: Array<{ name: string; ts: number }> = [];
    for (const name of entries) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!/^\d+$/.test(suffix)) continue;
      const ts = Number(suffix);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      candidates.push({ name, ts });
    }
    if (candidates.length === 0) return false;
    candidates.sort((a, b) => b.ts - a.ts);
    let chosen = candidates[0];
    if (legacyTrashId) {
      const match = /_(\d+)$/.exec(legacyTrashId);
      if (match) {
        const legacyTs = Number(match[1]);
        const exact = candidates.find((c) => c.ts === legacyTs);
        if (exact) {
          chosen = exact;
        } else if (Number.isFinite(legacyTs)) {
          // legacy 与内核回收站时间戳为两次先后调用，毫秒可能不同；取最接近的一次
          chosen = [...candidates].sort(
            (a, b) => Math.abs(a.ts - legacyTs) - Math.abs(b.ts - legacyTs)
          )[0];
        }
      }
    }
    await mkdir(kernelRoot, { recursive: true });
    await rename(join(trashRoot, chosen.name), target);
    return true;
  }

  /**
   * 删除内核承载会话的数据（幂等；运行时删除失败会上抛，供会话删除 fail-closed）。
   */
  async deleteKernelSession(sessionId: string): Promise<void> {
    const { dataDir } = this.resolveContext();
    this.getKernelStreamAppend();
    if (this.runtime) {
      await this.runtime.delete(sessionId);
    } else {
      const port = new JsonlSessionPersistence(
        join(dataDir, KERNEL_SESSIONS_DIR_NAME)
      );
      await port.delete(sessionId);
    }
    await new SessionMessageSnapshotStore(
      join(dataDir, KERNEL_SESSIONS_DIR_NAME)
    ).remove(sessionId);
  }

  async readEventsForFork(sessionId: string): Promise<LiriEvent[] | null> {
    const events = await readEventsForForkImpl(
      this._projectionHost(),
      sessionId
    );
    return events;
  }

  async readSessionEventsForKernel(
    sessionId: string
  ): Promise<LiriEvent[] | null> {
    const events = await readSessionEventsForKernelImpl(
      this._projectionHost(),
      sessionId
    );
    return events;
  }

  async deleteForkSession(childId: string): Promise<void> {
    await deleteForkSessionImpl(this._projectionHost(), childId);
  }
  private _projectionHost(): KernelProjectionHost {
    return {
      getKernelStreamAppend: () => this.getKernelStreamAppend(),
      getRuntime: () => this.runtime,
      isKernelSession: (sessionId) => this.isKernelSession(sessionId),
      deleteKernelSession: (sessionId) => this.deleteKernelSession(sessionId),
      resolveContext: () => this.resolveContext(),
      getProjectionOverlayCache: () => this.projectionOverlayCache,
    };
  }

  async appendProjectionEvent(
    sessionId: string,
    overlay: SessionProjectionOverlay
  ): Promise<{ ok: boolean; skipped?: boolean; reason?: string }> {
    const result = await appendProjectionEventImpl(
      this._projectionHost(),
      sessionId,
      overlay
    );
    return result;
  }

  async readProjectionOverlay(
    sessionId: string
  ): Promise<SessionProjectionOverlay | null> {
    const overlay = await readProjectionOverlayImpl(
      this._projectionHost(),
      sessionId
    );
    return overlay;
  }

  async getKernelSessionList(): Promise<UnifiedSession[] | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const listed = await this.kernelPort.list();
    const sessions: UnifiedSession[] = [];
    // 复用按会话 ID 的增量缓存：只对变更会话重放事件，避免列表每次全量回放所有会话。
    // 单会话损坏/格式不支持不得阻塞整个列表（#2921）：跳过并告警，其余会话照常返回。
    for (const item of listed) {
      try {
        const session = await this.getKernelSessionById(item.sessionId);
        if (session) sessions.push(session);
      } catch (err) {
        logger.warn('内核会话列表：跳过不可读会话', {
          sessionId: item.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    sessions.sort(
      (a, b) =>
        (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) ||
        a.id.localeCompare(b.id)
    );
    return sessions;
  }

  private async loadKernelLiteIndex(
    kernelRoot: string
  ): Promise<Map<string, KernelLiteIndexEntry>> {
    const entries = new Map<string, KernelLiteIndexEntry>();
    try {
      const raw = await readFile(
        join(kernelRoot, KERNEL_LITE_INDEX_FILE),
        'utf-8'
      );
      const parsed = JSON.parse(raw) as {
        version?: unknown;
        entries?: Record<string, unknown>;
      };
      if (parsed.version !== 1 || !parsed.entries) return entries;
      for (const [id, value] of Object.entries(parsed.entries)) {
        const entry = value as Partial<KernelLiteIndexEntry>;
        if (
          entry &&
          typeof entry.signature === 'string' &&
          entry.summary &&
          typeof entry.summary === 'object' &&
          (entry.summary as { id?: unknown }).id === id
        ) {
          entries.set(id, entry as KernelLiteIndexEntry);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('kernel lite index 读取失败，回退逐会话投影', {
          kernelRoot,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return entries;
  }

  private async saveKernelLiteIndex(
    kernelRoot: string,
    entries: Map<string, KernelLiteIndexEntry>
  ): Promise<void> {
    try {
      await mkdir(kernelRoot, { recursive: true });
      const target = join(kernelRoot, KERNEL_LITE_INDEX_FILE);
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(
        temp,
        JSON.stringify({
          version: 1,
          entries: Object.fromEntries(entries),
        }),
        'utf-8'
      );
      await rename(temp, target);
    } catch (err) {
      logger.warn('kernel lite index 写入失败（派生索引，不影响列表）', {
        kernelRoot,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Phase P2：lite 列表持久化轻量 metadata 索引。
   * 命中（generation+lastSeq 未变）直接返回摘要，不再逐会话回放事件；
   * 索引只是派生缓存，缺失/损坏自动回退完整投影重建。
   */
  async getKernelSessionLiteList(): Promise<LiteSessionSummary[] | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const { dataDir } = this.resolveContext();
    const kernelRoot = join(dataDir, KERNEL_SESSIONS_DIR_NAME);
    let listed;
    try {
      listed = await this.kernelPort.list();
    } catch (err) {
      logger.warn('kernel lite index 列举会话失败', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    const entries = await this.loadKernelLiteIndex(kernelRoot);
    const seen = new Set<string>();
    const summaries: LiteSessionSummary[] = [];
    let dirty = false;
    for (const item of listed) {
      const sessionId = item.sessionId;
      seen.add(sessionId);
      const signature = `${item.generation}:${item.lastSeq}`;
      const cached = entries.get(sessionId);
      if (cached && cached.signature === signature) {
        summaries.push(cached.summary);
        continue;
      }
      try {
        const session = await this.getKernelSessionById(sessionId);
        if (!session) {
          entries.delete(sessionId);
          dirty = true;
          continue;
        }
        const summary = toLiteSessionSummary(session);
        entries.set(sessionId, { signature, summary });
        summaries.push(summary);
        dirty = true;
      } catch (err) {
        // 单会话损坏不阻塞 lite 列表（#2921）
        logger.warn('kernel lite index 跳过不可读会话', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        entries.delete(sessionId);
        dirty = true;
      }
    }
    for (const id of [...entries.keys()]) {
      if (!seen.has(id)) {
        entries.delete(id);
        dirty = true;
      }
    }
    if (dirty) await this.saveKernelLiteIndex(kernelRoot, entries);
    return summaries;
  }

  async searchKernelSessions(query: string): Promise<UnifiedSession[] | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    return searchKernelSessionList(this.kernelPort, query, {
      overlayForSession: (sessionId) => this.readProjectionOverlay(sessionId),
    });
  }

  async getKernelSessionById(
    sessionId: string
  ): Promise<UnifiedSession | null> {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    const port = this.kernelPort;
    const overlay = await this.readProjectionOverlay(sessionId);
    let stat: Awaited<ReturnType<JsonlSessionPersistence['stat']>>;
    try {
      stat = await port.stat(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        this.sessionByIdCache.delete(sessionId);
        return null;
      }
      throw err;
    }
    const cacheKey = `${stat.generation}:${stat.lastSeq}:${stat.sizeBytes ?? 0}:${overlay ? JSON.stringify(overlay) : ''}`;
    const cached = this.sessionByIdCache.get(sessionId);
    if (cached && cached.key === cacheKey) {
      return {
        ...cached.session,
        metadata: { ...cached.session.metadata },
      };
    }
    const session = await projectKernelSessionById(port, sessionId, {
      overlayForSession: async () => overlay,
    });
    if (!session) {
      this.sessionByIdCache.delete(sessionId);
      return null;
    }
    this.sessionByIdCache.delete(sessionId);
    this.sessionByIdCache.set(sessionId, { key: cacheKey, session });
    return {
      ...session,
      metadata: { ...session.metadata },
    };
  }

  async getKernelSessionStats(
    sessionId?: string
  ): Promise<SessionStats | null> {
    if (sessionId) {
      const session = await this.getKernelSessionById(sessionId);
      if (!session) return null;
      return {
        totalSessions: 1,
        activeSessions: session.status === SessionStatus.ACTIVE ? 1 : 0,
        archivedSessions: session.status === SessionStatus.ARCHIVED ? 1 : 0,
        averageSessionDuration: 0,
        totalMessages: Number(session.metadata?.messageCount ?? 0),
        sessions: [session.id],
      };
    }
    const sessions = await this.getKernelSessionList();
    if (sessions === null) return null;
    let totalMessages = 0;
    let activeSessions = 0;
    let archivedSessions = 0;
    const ids: string[] = [];
    for (const session of sessions) {
      ids.push(session.id);
      totalMessages += Number(session.metadata?.messageCount ?? 0);
      if (session.status === SessionStatus.ACTIVE) activeSessions += 1;
      if (session.status === SessionStatus.ARCHIVED) archivedSessions += 1;
    }
    return {
      totalSessions: sessions.length,
      activeSessions,
      archivedSessions,
      averageSessionDuration: 0,
      totalMessages,
      sessions: ids,
    };
  }

  async searchKernelMessages(
    query: string,
    options?: {
      sessionId?: string;
      limit?: number;
      allowedSessionIds?: Set<string>;
    }
  ) {
    if (!this.getKernelStreamAppend() || !this.kernelPort) return null;
    return searchKernelMessages(this.kernelPort, query, {
      ...options,
      overlayForSession: (sessionId) => this.readProjectionOverlay(sessionId),
    });
  }

  async close(): Promise<void> {
    const runtime = this.runtime;
    this.runtime = null;
    this.kernelPort = null;
    this.cachedKey = '';
    this.cachedAppend = null;
    this.cachedRead = null;
    if (runtime) await runtime.close();
  }
}

export function createKernelRuntimeProvider(
  options?: KernelRuntimeProviderOptions
): KernelRuntimeProvider {
  return new KernelRuntimeProvider(options);
}

let sharedProvider: KernelRuntimeProvider | null = null;

/**
 * 生产进程共享的内核运行时提供器（单例）。
 *
 * 网关读取/删除/fork/投影钩子与 ChatManager 流式写入必须共用同一 runtime：
 * 否则会话写句柄持有在 ChatManager 的 pool 中，而网关删除走另一实例的 pool，
 * `port.delete` 会因进程级 activeWriters 占用而失败，导致删除失败/会话复活。
 */
export function getSharedKernelRuntimeProvider(): KernelRuntimeProvider {
  if (!sharedProvider) {
    sharedProvider = createKernelRuntimeProvider({ registerShutdown: true });
  }
  return sharedProvider;
}

/**
 * 将运行时提供器适配为 SessionGateway 内核读取钩子；
 * 策略未启用/无内核会话时返回 null（网关继续走旧存储）。
 */
export function createGatewayKernelFork(
  provider: KernelRuntimeProvider
): SessionGatewayKernelFork | null {
  if (!provider.getKernelStreamRead()) return null;
  return {
    isKernelSession: (sessionId) => provider.isKernelSession(sessionId),
    readEvents: (sessionId) => provider.readEventsForFork(sessionId),
    seedFork: async ({ childId, events, syntheticClosers, postSeedEvents }) => {
      const result = await provider.seedForkSession(
        childId,
        events,
        syntheticClosers,
        postSeedEvents
      );
      return {
        ok: result.ok,
        copied: result.copied,
        ...(result.error ? { error: result.error } : {}),
      };
    },
    deleteFork: (childId) => provider.deleteForkSession(childId),
  };
}

export function createGatewayKernelProjection(
  provider: KernelRuntimeProvider
): SessionGatewayKernelProjection | null {
  if (!provider.getKernelStreamRead()) return null;
  return {
    appendProjection: (sessionId, overlay) =>
      provider.appendProjectionEvent(sessionId, overlay),
  };
}

export function createGatewayKernelRead(
  provider: KernelRuntimeProvider
): SessionGatewayKernelRead | null {
  return {
    getMessages: async (sessionId, options) => {
      const hook = provider.getKernelStreamRead();
      if (!hook) return null;
      const messages = await hook.readSessionMessages(sessionId);
      if (messages === null) return null;
      const offset = options?.offset && options.offset > 0 ? options.offset : 0;
      const limit =
        options?.limit && options.limit > 0 ? options.limit : undefined;
      return limit !== undefined
        ? messages.slice(offset, offset + limit)
        : messages.slice(offset);
    },
    listSessions: async (filter) => {
      const sessions = await provider.getKernelSessionList();
      if (!filter || sessions === null) return sessions;
      // 与旧存储 SessionFilter 口径一致：内核会话合并后也必须遵守筛选条件
      return sessions.filter((session) => {
        if (filter.type && session.type !== filter.type) return false;
        if (filter.status && session.status !== filter.status) return false;
        if (filter.agentId && session.agentId !== filter.agentId) return false;
        if (filter.startDate && session.createdAt < filter.startDate)
          return false;
        if (filter.endDate && session.createdAt > filter.endDate) return false;
        return true;
      });
    },
    listLiteSessions: async () => provider.getKernelSessionLiteList(),
    searchSessions: async (query) => provider.searchKernelSessions(query),
    searchMessagesFTS: async (query, options) =>
      provider.searchKernelMessages(query, options),
    deleteSession: async (sessionId) => provider.deleteKernelSession(sessionId),
    trashSession: async (sessionId) => provider.trashKernelSession(sessionId),
    restoreTrashSession: async (sessionId, trashId) =>
      provider.restoreKernelSession(sessionId, trashId),
    listTrashSessions: async () => provider.listKernelTrashSessions(),
    readSessionEvents: (sessionId) =>
      provider.readSessionEventsForKernel(sessionId),
    readSessionGeneration: (sessionId) =>
      provider.readSessionGeneration(sessionId),
    readSessionSizeBytes: (sessionId) =>
      provider.readSessionSizeBytes(sessionId),
    isKernelSession: (sessionId) => provider.isKernelSession(sessionId),
    getSession: (sessionId) => provider.getKernelSessionById(sessionId),
    getSessionStats: (sessionId) => provider.getKernelSessionStats(sessionId),
    readProjectionOverlay: (sessionId) =>
      provider.readProjectionOverlay(sessionId),
  };
}
