/**
 * 阶段 P2（2026-12-22）：会话投影缓存（可丢弃可重建）。
 *
 * 缓存只保存事件副本与惰性投影快照；`invalidate()`/丢弃缓存后重新投影必须与
 * 全量重放完全一致（正确处理正确性口径，缓存优化不是权威来源）。
 */
import type { LiriEvent } from '../types/events';
import {
  SESSION_FORMAT_ERROR_KIND,
  SessionFormatUnsupportedError,
} from '../contracts/sessionPersistenceContract';
import {
  deriveSessionSurface,
  type SessionSurfaceProjection,
} from './SessionSurfaceProjection';
import {
  projectSessionSummary,
  searchProjectedMessages,
  type ProjectedMessageMatch,
  type SearchProjectedOptions,
  type SessionSummaryProjection,
} from './SessionQueryProjection';
import {
  deriveKernelCheckpointFromEvents,
  type DeriveKernelCheckpointParams,
} from './SessionCheckpointProjection';
import type { SessionCheckpoint } from '../types/checkpoint';

export interface SessionProjectionSnapshot {
  summary: SessionSummaryProjection;
  surface: SessionSurfaceProjection;
}

/** 事件数组内存近似（UTF-16 JSON 字符数 * 2）；用于缓存字节预算 */
export function estimateEventsMemoryBytes(
  events: readonly LiriEvent[]
): number {
  if (events.length === 0) return 0;
  try {
    return JSON.stringify(events).length * 2;
  } catch {
    return events.length * 1024;
  }
}

export class SessionProjectionCache {
  private events: LiriEvent[] = [];
  private snapshot: SessionProjectionSnapshot | null = null;
  private eventsBytes = 0;

  constructor(initialEvents: readonly LiriEvent[] = []) {
    this.load(initialEvents);
  }

  load(events: readonly LiriEvent[]): void {
    let lastSeq = 0;
    for (const event of events) {
      if (event.seq <= lastSeq) {
        throw new SessionFormatUnsupportedError(
          `non-monotonic event seq during cache load: ${event.seq} <= ${lastSeq}`,
          SESSION_FORMAT_ERROR_KIND.seqGap
        );
      }
      lastSeq = event.seq;
    }
    this.events = [...events];
    this.eventsBytes = estimateEventsMemoryBytes(events);
    this.snapshot = null;
  }

  /** #2853：返回本次新增字节估算，供宿主复用避免重复序列化 */
  append(event: LiriEvent): number {
    const lastSeq =
      this.events.length > 0 ? this.events[this.events.length - 1].seq : 0;
    if (event.seq <= lastSeq) {
      throw new SessionFormatUnsupportedError(
        `non-monotonic event seq during cache append: ${event.seq} <= ${lastSeq}`,
        SESSION_FORMAT_ERROR_KIND.seqGap
      );
    }
    this.events.push(event);
    const delta = estimateEventsMemoryBytes([event]);
    this.eventsBytes += delta;
    this.snapshot = null;
    return delta;
  }

  get estimatedBytes(): number {
    return this.eventsBytes;
  }

  invalidate(): void {
    this.snapshot = null;
  }

  get eventCount(): number {
    return this.events.length;
  }

  get lastSeq(): number {
    return this.events.length > 0 ? this.events[this.events.length - 1].seq : 0;
  }

  getEvents(): LiriEvent[] {
    return [...this.events];
  }

  getSnapshot(): SessionProjectionSnapshot {
    if (!this.snapshot) {
      this.snapshot = {
        summary: projectSessionSummary(this.events),
        surface: deriveSessionSurface(this.events),
      };
    }
    return this.snapshot;
  }

  getSummary(): SessionSummaryProjection {
    return this.getSnapshot().summary;
  }

  getSurface(): SessionSurfaceProjection {
    return this.getSnapshot().surface;
  }

  search(
    query: string,
    options: SearchProjectedOptions = {}
  ): ProjectedMessageMatch[] {
    // 搜索按查询动态计算；事件列表是唯一输入（缓存丢弃后结果等价）
    return searchProjectedMessages(this.events, query, options);
  }

  checkpoint(params: DeriveKernelCheckpointParams): SessionCheckpoint {
    return deriveKernelCheckpointFromEvents(this.events, params);
  }
}
