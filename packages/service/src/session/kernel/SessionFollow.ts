/**
 * Task 14：Follow 重连协议纯逻辑。
 *
 * 打开订阅时携带 opening snapshot 的 lastSeq/generation；后续到达事件按 seq
 * 截断/去重，缺口或 generation 变化时要求重新同步完整 opening snapshot。
 * 本模块不读写磁盘，也不持有传输层连接。
 */
import type { LiriEvent } from "../types/events";
import type { SessionObservation } from "./SessionObservation";
import type { LiveTurnSnapshot } from "./SessionLiveProjection";

export interface SessionFollowOpening {
  observation: SessionObservation;
  liveTurnSnapshot: LiveTurnSnapshot | null;
}

export interface SessionFollowAcceptResult {
  accepted: boolean;
  duplicate: boolean;
  stale: boolean;
  gap: boolean;
  needsResync: boolean;
}

export class SessionFollowBuffer {
  private cursorSeq: number;
  private generation: number;
  private pending: LiriEvent[] = [];

  constructor(openingLastSeq: number, generation: number) {
    this.cursorSeq = openingLastSeq;
    this.generation = generation;
  }

  getCursorSeq(): number {
    return this.cursorSeq;
  }

  getGeneration(): number {
    return this.generation;
  }

  accept(
    event: LiriEvent,
    generation: number = this.generation,
  ): SessionFollowAcceptResult {
    if (!Number.isInteger(event.seq) || event.seq <= 0) {
      return {
        accepted: false,
        duplicate: false,
        stale: false,
        gap: true,
        needsResync: true,
      };
    }
    if (generation !== this.generation) {
      return {
        accepted: false,
        duplicate: false,
        stale: false,
        gap: false,
        needsResync: true,
      };
    }
    if (event.seq < this.cursorSeq) {
      return {
        accepted: false,
        duplicate: false,
        stale: true,
        gap: false,
        needsResync: false,
      };
    }
    if (event.seq === this.cursorSeq) {
      return {
        accepted: false,
        duplicate: true,
        stale: true,
        gap: false,
        needsResync: false,
      };
    }
    if (event.seq > this.cursorSeq + 1) {
      return {
        accepted: false,
        duplicate: false,
        stale: false,
        gap: true,
        needsResync: true,
      };
    }
    this.cursorSeq = event.seq;
    this.pending.push(event);
    return {
      accepted: true,
      duplicate: false,
      stale: false,
      gap: false,
      needsResync: false,
    };
  }

  markResync(openingLastSeq: number, generation: number): void {
    if (
      !Number.isInteger(openingLastSeq) ||
      openingLastSeq < 0 ||
      !Number.isInteger(generation) ||
      generation <= 0
    ) {
      return;
    }
    if (
      generation === this.generation &&
      openingLastSeq < this.cursorSeq
    ) {
      return;
    }
    this.cursorSeq = openingLastSeq;
    this.generation = generation;
    this.pending = [];
  }

  drain(): LiriEvent[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }
}
