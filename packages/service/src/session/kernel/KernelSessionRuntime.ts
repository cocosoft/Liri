/**
 * 阶段 P2/P3（2026-12-22）：新内核会话运行时门面。
 *
 * 把 canary 路由、写句柄池、投影缓存、搜索索引、检查点与恢复整合为单入口，
 * 供生产读写路径按会话接入；所有读投影/搜索/检查点均由事件重建（可丢弃重建）。
 */
import type { LiriEvent } from '../types/events';
import type {
  SessionAppendResult,
  SessionEventInput,
  SessionPersistencePort,
} from '../contracts/sessionPersistenceContract';
import { SessionCanaryPolicyStore } from './SessionCanaryPolicy';
import {
  SessionCanaryRouter,
  type RouteSessionOptions,
} from './SessionCanaryRouter';
import {
  SESSION_FACT_SOURCE,
  type SessionCanaryPolicy,
} from './SessionCanaryPolicy';
import {
  CANARY_GATE_REASON,
  type SessionCanaryGateDecision,
} from './SessionCanaryGate';
import { SessionHandlePool } from './SessionHandlePool';
import {
  estimateEventsMemoryBytes,
  SessionProjectionCache,
} from './SessionProjectionCache';
import {
  SessionEventSearchIndex,
  type SessionSearchHit,
  type SessionSearchIndexOptions,
} from './SessionEventSearchIndex';
import {
  deriveKernelCheckpointFromEvents,
  type DeriveKernelCheckpointParams,
} from './SessionCheckpointProjection';
import {
  recoverInterruptedTurns,
  type RecoveryExecutionResult,
  type RecoveryPlanOptions,
} from './SessionRecovery';
import type { SessionCheckpoint } from '../types/checkpoint';
import type { UnifiedMessage } from '../types/UnifiedMessage';
import type { SessionSummaryProjection } from './SessionQueryProjection';
import type { SessionSurfaceProjection } from './SessionSurfaceProjection';
import { InvariantSessionPersistence } from './InvariantSessionPersistence';
import { exportKernelEventsToLegacyMessages } from './KernelLegacyExport';
import { KERNEL_METRIC, kernelMetrics } from './SessionKernelMetrics';
import { SessionProjectionSnapshotStore } from './SessionProjectionSnapshot';
import { registerMemoryAttributionProvider } from '@openliri/infra/monitoring/memProfile';
import { broadcastSessionEvent } from './SessionEventBroadcast';
import {
  makeEventRevision,
  type SessionObservation,
  type SessionObservationMeta,
} from './SessionObservation';

const MAX_SESSION_PROJECTION_CACHES = 32;
const MAX_SESSION_SEARCH_INDEXES = 32;
const DEFAULT_MAX_EVENT_CACHE_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_PROJECTION_CACHE_BYTES = 48 * 1024 * 1024;

export const KERNEL_RUNTIME_REASON = {
  factSourceLegacy: 'FACT_SOURCE_LEGACY',
} as const;

export type KernelRuntimeAppendResult =
  | SessionAppendResult
  | {
      ok: false;
      code: typeof KERNEL_RUNTIME_REASON.factSourceLegacy;
      message: string;
    };

export interface KernelSessionRuntimeOptions {
  port: SessionPersistencePort;
  store: SessionCanaryPolicyStore;
  legacyFilePathForSession: (sessionId: string) => string;
  autoRollbackOnMismatch?: boolean;
  requireShadowForExisting?: boolean;
  /** 默认 true：写入前执行会话不变量校验并 fail-closed */
  enforceInvariants?: boolean;
  /** 可选的投影快照根目录（通常为内核会话根；缺省只用内存缓存） */
  projectionSnapshotRoot?: string;
  /** 事件缓存字节预算（默认 48MB，超出逐出最久未用会话） */
  maxEventCacheBytes?: number;
  /** 投影缓存字节预算（默认 48MB，超出逐出最久未用会话） */
  maxProjectionCacheBytes?: number;
}

/** #2919：活动 KernelSessionRuntime 集合（内存归因与压力释放） */
const kernelRuntimeInstances = new Set<KernelSessionRuntime>();

registerMemoryAttributionProvider({
  name: 'sessionKernelRuntimeCaches',
  collect: () => {
    let entries = 0;
    let bytes = 0;
    const topSessions: Array<{ sessionId: string; bytes: number }> = [];
    for (const runtime of kernelRuntimeInstances) {
      const stats = runtime.getMemoryStats();
      entries += stats.eventCacheEntries + stats.projectionCacheEntries;
      bytes += stats.eventCacheBytes + stats.projectionCacheBytes;
      topSessions.push(...stats.topSessions);
    }
    topSessions.sort((a, b) => b.bytes - a.bytes);
    return {
      entries,
      bytes,
      details: {
        instances: kernelRuntimeInstances.size,
        topSessions: topSessions.slice(0, 10),
      },
    };
  },
});

/** #2919：memory:pressure L1+ 释放所有内核运行时派生缓存（不关闭写句柄） */
export function releaseKernelRuntimeCachesForPressure(): {
  eventCacheEntries: number;
  projectionCacheEntries: number;
  searchIndexEntries: number;
} {
  const totals = { eventCacheEntries: 0, projectionCacheEntries: 0, searchIndexEntries: 0 };
  for (const runtime of kernelRuntimeInstances) {
    const released = runtime.releaseMemoryCachesForPressure();
    totals.eventCacheEntries += released.eventCacheEntries;
    totals.projectionCacheEntries += released.projectionCacheEntries;
    totals.searchIndexEntries += released.searchIndexEntries;
  }
  return totals;
}

export class KernelSessionRuntime {
  readonly pool: SessionHandlePool;
  readonly router: SessionCanaryRouter;
  private readonly port: SessionPersistencePort;
  private readonly caches = new Map<string, SessionProjectionCache>();
  private readonly projectionCacheBytesBySession = new Map<string, number>();
  private projectionCacheBytes = 0;
  private readonly cacheGenerations = new Map<string, number>();
  private readonly eventsCache = new Map<
    string,
    { generation: number; lastSeq: number; events: LiriEvent[]; bytes: number }
  >();
  private eventsCacheBytes = 0;
  private readonly searchIndexes = new Map<string, SessionEventSearchIndex>();
  private readonly projectionSnapshots: SessionProjectionSnapshotStore | null;
  private readonly maxEventCacheBytes: number;
  private readonly maxProjectionCacheBytes: number;

  constructor(private readonly options: KernelSessionRuntimeOptions) {
    this.maxEventCacheBytes =
      options.maxEventCacheBytes ?? DEFAULT_MAX_EVENT_CACHE_BYTES;
    this.maxProjectionCacheBytes =
      options.maxProjectionCacheBytes ?? DEFAULT_MAX_PROJECTION_CACHE_BYTES;
    this.port =
      options.enforceInvariants === false
        ? options.port
        : new InvariantSessionPersistence(options.port);
    this.pool = new SessionHandlePool(this.port);
    this.projectionSnapshots = options.projectionSnapshotRoot
      ? new SessionProjectionSnapshotStore(options.projectionSnapshotRoot)
      : null;
    this.router = new SessionCanaryRouter({
      store: options.store,
      port: this.port,
      legacyFilePathForSession: options.legacyFilePathForSession,
      autoRollbackOnMismatch: options.autoRollbackOnMismatch,
      requireShadowForExisting: options.requireShadowForExisting,
    });
    kernelRuntimeInstances.add(this);
  }

  /** #2919：运行时派生缓存统计（不触发读盘） */
  getMemoryStats(): {
    eventCacheEntries: number;
    eventCacheBytes: number;
    maxEventCacheBytes: number;
    projectionCacheEntries: number;
    projectionCacheBytes: number;
    maxProjectionCacheBytes: number;
    searchIndexEntries: number;
    topSessions: Array<{ sessionId: string; bytes: number }>;
  } {
    const top: Array<{ sessionId: string; bytes: number }> = [];
    for (const [sessionId, entry] of this.eventsCache) {
      top.push({ sessionId, bytes: entry.bytes });
    }
    for (const [sessionId, bytes] of this.projectionCacheBytesBySession) {
      const existing = top.find((item) => item.sessionId === sessionId);
      if (existing) existing.bytes += bytes;
      else top.push({ sessionId, bytes });
    }
    top.sort((a, b) => b.bytes - a.bytes);
    return {
      eventCacheEntries: this.eventsCache.size,
      eventCacheBytes: this.eventsCacheBytes,
      maxEventCacheBytes: this.maxEventCacheBytes,
      projectionCacheEntries: this.caches.size,
      projectionCacheBytes: this.projectionCacheBytes,
      maxProjectionCacheBytes: this.maxProjectionCacheBytes,
      searchIndexEntries: this.searchIndexes.size,
      topSessions: top.slice(0, 5),
    };
  }

  /** #2919：清空可重建派生缓存（不关闭句柄；下次读取按需重建） */
  releaseMemoryCachesForPressure(): {
    eventCacheEntries: number;
    projectionCacheEntries: number;
    searchIndexEntries: number;
  } {
    const released = {
      eventCacheEntries: this.eventsCache.size,
      projectionCacheEntries: this.caches.size,
      searchIndexEntries: this.searchIndexes.size,
    };
    this.caches.clear();
    this.projectionCacheBytesBySession.clear();
    this.projectionCacheBytes = 0;
    this.eventsCache.clear();
    this.eventsCacheBytes = 0;
    this.searchIndexes.clear();
    return released;
  }

  private async readStat(sessionId: string) {
    if (typeof this.port.stat === 'function') {
      return this.port.stat(sessionId);
    }
    const summaries = await this.port.list();
    const found = summaries.find((item) => item.sessionId === sessionId);
    if (!found) {
      const { SessionNotFoundError } =
        await import('../contracts/sessionPersistenceContract');
      throw new SessionNotFoundError(sessionId);
    }
    return { ...found, sizeBytes: undefined };
  }

  decide(
    sessionId: string,
    routeOptions: RouteSessionOptions = {}
  ): Promise<SessionCanaryGateDecision> {
    return this.router.decide(sessionId, routeOptions);
  }

  async readAllEvents(sessionId: string): Promise<LiriEvent[]> {
    const cache = this.caches.get(sessionId);
    if (cache) {
      try {
        const stat = await this.readStat(sessionId);
        if (this.validMemoryCache(sessionId, stat)) {
          return cache.getEvents();
        }
      } catch {
        // @ignore-catch — stat 不可用时回退只读打开，保持原有读取/错误语义
      }
    }
    const cachedEvents = this.eventsCache.get(sessionId);
    if (cachedEvents) {
      try {
        const stat = await this.readStat(sessionId);
        if (
          stat.generation === cachedEvents.generation &&
          stat.lastSeq === cachedEvents.lastSeq
        ) {
          this.eventsCache.delete(sessionId);
          this.eventsCache.set(sessionId, cachedEvents);
          return cachedEvents.events;
        }
      } catch {
        // @ignore-catch — stat 不可用时回退只读打开，保持原有读取/错误语义
      }
    }
    const reader = await this.port.openReadOnly(sessionId);
    const events: LiriEvent[] = [];
    try {
      for await (const event of reader.readAll()) {
        events.push(event);
      }
    } finally {
      await reader.close();
    }
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
    const bytes = estimateEventsMemoryBytes(events);
    this.deleteEventsCache(sessionId);
    if (bytes <= this.maxEventCacheBytes) {
      this.eventsCache.set(sessionId, {
        generation: reader.generation,
        lastSeq,
        events,
        bytes,
      });
      this.eventsCacheBytes += bytes;
      this.trimEventsCache();
    }
    return events;
  }

  private deleteEventsCache(sessionId: string): void {
    const cached = this.eventsCache.get(sessionId);
    if (cached) {
      this.eventsCacheBytes = Math.max(0, this.eventsCacheBytes - cached.bytes);
      this.eventsCache.delete(sessionId);
    }
  }

  private trimEventsCache(): void {
    while (
      this.eventsCache.size > MAX_SESSION_PROJECTION_CACHES ||
      this.eventsCacheBytes > this.maxEventCacheBytes
    ) {
      const oldest = this.eventsCache.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.deleteEventsCache(oldest);
    }
  }

  private deleteProjectionCache(sessionId: string): void {
    if (this.caches.delete(sessionId)) {
      const bytes = this.projectionCacheBytesBySession.get(sessionId) ?? 0;
      this.projectionCacheBytesBySession.delete(sessionId);
      this.projectionCacheBytes = Math.max(
        0,
        this.projectionCacheBytes - bytes
      );
    }
    this.cacheGenerations.delete(sessionId);
  }

  private trimProjectionCaches(): void {
    while (
      this.caches.size > MAX_SESSION_PROJECTION_CACHES ||
      this.projectionCacheBytes > this.maxProjectionCacheBytes
    ) {
      const oldest = this.caches.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.deleteProjectionCache(oldest);
    }
  }

  private rememberProjectionCache(
    sessionId: string,
    cache: SessionProjectionCache,
    generation?: number
  ): void {
    this.deleteProjectionCache(sessionId);
    const bytes = cache.estimatedBytes;
    if (bytes <= this.maxProjectionCacheBytes) {
      this.caches.set(sessionId, cache);
      this.projectionCacheBytesBySession.set(sessionId, bytes);
      this.projectionCacheBytes += bytes;
    }
    if (generation !== undefined) {
      this.cacheGenerations.set(sessionId, generation);
    }
    this.trimProjectionCaches();
  }

  private rememberSearchIndex(
    sessionId: string,
    index: SessionEventSearchIndex
  ): void {
    this.searchIndexes.delete(sessionId);
    this.searchIndexes.set(sessionId, index);
    while (this.searchIndexes.size > MAX_SESSION_SEARCH_INDEXES) {
      const oldest = this.searchIndexes.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.searchIndexes.delete(oldest);
    }
  }

  private async refreshCache(
    sessionId: string
  ): Promise<SessionProjectionCache> {
    const events = await this.readAllEvents(sessionId);
    let cache = this.caches.get(sessionId);
    if (!cache) {
      cache = new SessionProjectionCache(events);
    } else {
      cache.load(events);
    }
    this.rememberProjectionCache(sessionId, cache);
    return cache;
  }

  private validMemoryCache(
    sessionId: string,
    stat: { generation: number; lastSeq: number }
  ): SessionProjectionCache | null {
    const cache = this.caches.get(sessionId);
    if (!cache || cache.lastSeq !== stat.lastSeq) return null;
    const knownGeneration = this.cacheGenerations.get(sessionId);
    if (knownGeneration !== undefined && knownGeneration !== stat.generation) {
      return null;
    }
    this.caches.delete(sessionId);
    this.caches.set(sessionId, cache);
    return cache;
  }

  /**
   * 轻量读取 identity 元数据（仅供只需 eventRevision/计数的调用方）。
   *
   * 不解析完整 projection 快照（surface/messages 可能达数 MB）；优先读
   * snapshot 元数据/头部，内存投影缓存命中时直接复用，缺失时才回退事件读取。
   */
  async observeMeta(sessionId: string): Promise<SessionObservationMeta> {
    const stat = await this.readStat(sessionId);
    let eventCount: number | null = null;
    if (this.projectionSnapshots) {
      const meta = await this.projectionSnapshots.loadMeta(sessionId, {
        formatGeneration: stat.generation,
        lastSeq: stat.lastSeq,
        sizeBytes: stat.sizeBytes ?? 0,
      });
      if (meta) eventCount = meta.eventCount;
    }
    if (eventCount === null) {
      const memoryCache = this.validMemoryCache(sessionId, stat);
      if (memoryCache) eventCount = memoryCache.eventCount;
    }
    if (eventCount === null) {
      const events = await this.readAllEvents(sessionId);
      eventCount = events.length;
    }
    return {
      sessionId,
      generation: stat.generation,
      lastSeq: stat.lastSeq,
      eventCount,
      eventRevision: makeEventRevision(
        stat.generation,
        stat.lastSeq,
        eventCount
      ),
    };
  }

  async observe(sessionId: string): Promise<SessionObservation> {
    if (this.projectionSnapshots) {
      const stat = await this.readStat(sessionId);
      const identity = {
        formatGeneration: stat.generation,
        lastSeq: stat.lastSeq,
        sizeBytes: stat.sizeBytes ?? 0,
      };
      const cached = await this.projectionSnapshots.load(sessionId, identity);
      if (cached) {
        kernelMetrics.inc(KERNEL_METRIC.snapshotHit);
        return {
          sessionId,
          generation: stat.generation,
          lastSeq: stat.lastSeq,
          eventCount: cached.eventCount,
          eventRevision: makeEventRevision(
            stat.generation,
            stat.lastSeq,
            cached.eventCount
          ),
          summary: cached.snapshot.summary,
          surface: cached.snapshot.surface,
        };
      }
      const memoryCache = this.validMemoryCache(sessionId, stat);
      if (memoryCache) {
        const summary = memoryCache.getSummary();
        const surface = memoryCache.getSurface();
        await this.projectionSnapshots.save(
          sessionId,
          identity,
          { summary, surface },
          memoryCache.eventCount
        );
        kernelMetrics.inc(KERNEL_METRIC.snapshotRebuild);
        return {
          sessionId,
          generation: stat.generation,
          lastSeq: memoryCache.lastSeq,
          eventCount: memoryCache.eventCount,
          eventRevision: makeEventRevision(
            stat.generation,
            memoryCache.lastSeq,
            memoryCache.eventCount
          ),
          summary,
          surface,
        };
      }
      const cache = await this.refreshCache(sessionId);
      this.cacheGenerations.set(sessionId, stat.generation);
      const summary = cache.getSummary();
      const surface = cache.getSurface();
      await this.projectionSnapshots.save(
        sessionId,
        identity,
        { summary, surface },
        cache.eventCount
      );
      kernelMetrics.inc(KERNEL_METRIC.snapshotRebuild);
      return {
        sessionId,
        generation: stat.generation,
        lastSeq: cache.lastSeq,
        eventCount: cache.eventCount,
        eventRevision: makeEventRevision(
          stat.generation,
          cache.lastSeq,
          cache.eventCount
        ),
        summary,
        surface,
      };
    }
    const stat = await this.readStat(sessionId);
    const memoryCache = this.validMemoryCache(sessionId, stat);
    const cache = memoryCache ?? (await this.refreshCache(sessionId));
    if (!memoryCache) this.cacheGenerations.set(sessionId, stat.generation);
    return {
      sessionId,
      generation: stat.generation,
      lastSeq: cache.lastSeq,
      eventCount: cache.eventCount,
      eventRevision: makeEventRevision(
        stat.generation,
        cache.lastSeq,
        cache.eventCount
      ),
      summary: cache.getSummary(),
      surface: cache.getSurface(),
    };
  }

  async project(sessionId: string): Promise<{
    summary: SessionSummaryProjection;
    surface: SessionSurfaceProjection;
    lastSeq: number;
  }> {
    const observation = await this.observe(sessionId);
    return {
      summary: observation.summary,
      surface: observation.surface,
      lastSeq: observation.lastSeq,
    };
  }

  async search(
    sessionId: string,
    query: string,
    options: SessionSearchIndexOptions = {}
  ): Promise<SessionSearchHit[]> {
    const events = await this.readAllEvents(sessionId);
    let index = this.searchIndexes.get(sessionId);
    if (!index) {
      index = new SessionEventSearchIndex(events);
    } else {
      index.load(events);
    }
    this.rememberSearchIndex(sessionId, index);
    return index.search(query, options);
  }

  async checkpoint(
    sessionId: string,
    params: DeriveKernelCheckpointParams
  ): Promise<SessionCheckpoint> {
    const events = await this.readAllEvents(sessionId);
    return deriveKernelCheckpointFromEvents(events, params);
  }

  /** 从事件派生旧消息模型（供读路径/导出复用；log-only 事件不导出） */
  async readMessages(sessionId: string): Promise<UnifiedMessage[]> {
    const events = await this.readAllEvents(sessionId);
    return exportKernelEventsToLegacyMessages(events);
  }

  /** 释放会话写句柄与内存缓存（不删除持久数据；软删除/恢复前清理状态用） */
  async releaseSession(sessionId: string): Promise<void> {
    await this.pool.closeSession(sessionId);
    this.deleteProjectionCache(sessionId);
    this.deleteEventsCache(sessionId);
    this.searchIndexes.delete(sessionId);
  }

  /** 安全删除会话：先释放句柄与缓存，再删除内核端口数据（幂等） */
  async delete(sessionId: string): Promise<void> {
    await this.releaseSession(sessionId);
    await this.projectionSnapshots?.remove(sessionId);
    await this.port.delete(sessionId);
  }

  async append(
    sessionId: string,
    event: SessionEventInput,
    routeOptions: RouteSessionOptions = {}
  ): Promise<KernelRuntimeAppendResult> {
    const decision = await this.decide(sessionId, routeOptions);
    if (decision.source !== SESSION_FACT_SOURCE.kernel) {
      return {
        ok: false,
        code: KERNEL_RUNTIME_REASON.factSourceLegacy,
        message: `session fact source is legacy (${decision.reason})`,
      };
    }
    const result = await this.pool.append(sessionId, event);
    kernelMetrics.inc(
      result.ok ? KERNEL_METRIC.appendOk : KERNEL_METRIC.appendRejected
    );
    // 写入成功后增量推进已有内存投影缓存；缓存不可用时丢弃，下次读从事件重建
    if (result.ok) {
      const writtenEvent = {
        type: event.type,
        schemaVersion: event.schemaVersion ?? 1,
        seq: result.seq,
        time: event.time,
        sessionId,
        data: event.data,
        ...(event.sourceEventSeqs
          ? { sourceEventSeqs: event.sourceEventSeqs }
          : {}),
      } as LiriEvent;
      let writtenEventBytes: number | undefined;
      const cache = this.caches.get(sessionId);
      if (cache && cache.lastSeq === result.seq - 1) {
        // #2853：append 返回本次字节估算，宿主复用它更新全局统计/事件缓存，避免重复序列化
        writtenEventBytes = cache.append(writtenEvent);
        const nextBytes =
          (this.projectionCacheBytesBySession.get(sessionId) ?? 0) +
          writtenEventBytes;
        this.projectionCacheBytesBySession.set(sessionId, nextBytes);
        this.projectionCacheBytes += writtenEventBytes;
        this.trimProjectionCaches();
      } else {
        this.deleteProjectionCache(sessionId);
      }
      const cachedEvents = this.eventsCache.get(sessionId);
      if (cachedEvents && cachedEvents.lastSeq === result.seq - 1) {
        const delta =
          writtenEventBytes ?? estimateEventsMemoryBytes([writtenEvent]);
        cachedEvents.events.push(writtenEvent);
        cachedEvents.lastSeq = result.seq;
        cachedEvents.bytes += delta;
        this.eventsCacheBytes += delta;
        this.trimEventsCache();
      } else {
        this.deleteEventsCache(sessionId);
      }
      broadcastSessionEvent(writtenEvent);
    } else {
      this.deleteProjectionCache(sessionId);
      this.deleteEventsCache(sessionId);
    }
    this.searchIndexes.delete(sessionId);
    if (result.ok && decision.reason !== CANARY_GATE_REASON.alreadySwitched) {
      // 首次成功切到内核后标记为已切换；后续写入/读取不再受影子门禁阻塞
      await this.options.store.markSwitched(sessionId);
    }
    return result;
  }

  async recover(
    sessionId: string,
    options: RecoveryPlanOptions = {}
  ): Promise<RecoveryExecutionResult> {
    const result = await recoverInterruptedTurns(this.port, sessionId, options);
    if (result.appended > 0) {
      kernelMetrics.inc(KERNEL_METRIC.recoveryClosers, result.appended);
      this.deleteProjectionCache(sessionId);
      this.deleteEventsCache(sessionId);
      this.searchIndexes.delete(sessionId);
    }
    const failures = result.results.filter((item) => !item.ok).length;
    if (failures > 0) {
      kernelMetrics.inc(KERNEL_METRIC.recoveryFailures, failures);
    }
    return result;
  }

  async readPolicy(): Promise<SessionCanaryPolicy> {
    return this.options.store.load();
  }

  async flush(sessionId: string): Promise<void> {
    await this.pool.flush(sessionId);
  }

  async flushAll(): Promise<void> {
    await this.pool.flushAll();
  }

  async close(): Promise<void> {
    await this.pool.closeAll();
    this.caches.clear();
    this.projectionCacheBytesBySession.clear();
    this.projectionCacheBytes = 0;
    this.cacheGenerations.clear();
    this.eventsCache.clear();
    this.eventsCacheBytes = 0;
    this.searchIndexes.clear();
  }
}
