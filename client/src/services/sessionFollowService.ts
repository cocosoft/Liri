/**
 * Task 21：客户端会话事件 Follow 传输层订阅。
 *
 * 消费服务端通过 `/v1/events` 广播的 `session:event`；按 seq 去重、连续序号直接
 * 投递，缺口时通过 trajectoryService.getEvents 拉取完整事件切口补洞。
 * 本模块不持有第二套事实源，也不替代现有 chat 流。
 */
import type { LiriEvent } from "../types";
import { sseService } from "./sseService";
import { handleClientError } from "../utils/handleError";
import {
  trajectoryService,
  type SessionFollowOpening,
} from "./trajectoryService";

export interface SessionFollowHandlers {
  onEvent: (event: LiriEvent) => void;
  onSnapshot?: (opening: SessionFollowOpening) => void;
  onResync?: (count: number) => void;
  onError?: (err: unknown) => void;
}

export interface SessionFollowHandle {
  unsubscribe: () => void;
  getCursorSeq: () => number;
}

export function followSessionEvents(
  sessionId: string,
  handlers: SessionFollowHandlers,
  initialCursorSeq = 0,
): SessionFollowHandle {
  let cursorSeq = initialCursorSeq;
  let resyncing = false;
  let generation: number | undefined;
  const pendingEvents: LiriEvent[] = [];

  const drainPending = (): void => {
    if (resyncing) return;
    const queued = pendingEvents.splice(0);
    for (const e of queued) acceptEvent(e);
  };

  const applyObservation = async (resync: boolean): Promise<void> => {
    if (resyncing && !resync) return;
    resyncing = true;
    try {
      const opening = await trajectoryService.getSessionObservation(sessionId);
      const openingSeq = opening.observation.lastSeq;
      if (!resync && openingSeq < cursorSeq) return;
      const previousGeneration = generation;
      if (opening.observation.generation !== undefined) {
        generation = opening.observation.generation;
      }
      const generationChanged =
        opening.observation.generation !== undefined &&
        previousGeneration !== undefined &&
        previousGeneration !== opening.observation.generation;
      // #2843：代际切换/回滚后 lastSeq 可能回退；resync 或代际变化必须重置游标，
      // 否则新代际事件会因 seq <= 旧 cursorSeq 被永久静默丢弃。
      if (resync || generationChanged || openingSeq < cursorSeq) {
        cursorSeq = openingSeq;
      } else {
        cursorSeq = Math.max(cursorSeq, openingSeq);
      }
      handlers.onSnapshot?.(opening);
      handlers.onResync?.(0);
    } catch (err: unknown) {
      if (handlers.onError) {
        handlers.onError(err);
      } else {
        handleClientError(err, {
          module: "services:sessionFollow",
          action: "getSessionObservation",
        });
      }
    } finally {
      resyncing = false;
      drainPending();
    }
  };

  /** 2026-12-27 Issue #1146：缺口补洞循环翻页（hasMore / 满页），直到追平目标 seq。 */
  const fetchGap = async (targetSeq: number): Promise<void> => {
    let delivered = 0;
    while (cursorSeq < targetSeq) {
      const before = cursorSeq;
      const response = await trajectoryService.getEvents(sessionId, {
        fromSeq: cursorSeq + 1,
        limit: 10000,
      });
      const fresh = response.events
        .filter((e) => Number.isInteger(e.seq) && e.seq > cursorSeq)
        .sort((a, b) => a.seq - b.seq);
      if (fresh.length === 0) break;
      for (const e of fresh) {
        if (e.seq <= cursorSeq) continue;
        cursorSeq = e.seq;
        handlers.onEvent(e);
        delivered += 1;
      }
      const fullPage = fresh.length >= 10000;
      if (response.hasMore !== true && !fullPage) break;
      if (cursorSeq <= before) break;
    }
    handlers.onResync?.(delivered);
  };

  const acceptEvent = (event: LiriEvent): void => {
    if (!Number.isInteger(event.seq) || event.seq <= 0) return;
    const eventGeneration = (event as LiriEvent & { generation?: number })
      .generation;
    if (
      generation !== undefined &&
      eventGeneration !== undefined &&
      eventGeneration !== generation
    ) {
      // #2843：代际变化时保留该事件待重同步后按新游标重放，避免连带丢失首条新事件
      pendingEvents.push(event);
      void applyObservation(true);
      return;
    }
    if (event.seq <= cursorSeq) return;
    if (event.seq === cursorSeq + 1) {
      cursorSeq = event.seq;
      handlers.onEvent(event);
      return;
    }
    if (resyncing) {
      // 2026-12-27 Issue #1146：补洞期间到达的后续事件排队，补洞完成后按序重放
      pendingEvents.push(event);
      return;
    }
    resyncing = true;
    void fetchGap(event.seq)
      .catch((err: unknown) => {
        handlers.onError?.(err);
      })
      .finally(() => {
        resyncing = false;
        drainPending();
      });
  };

  const listener = (data: Record<string, unknown>): void => {
    if (data.sessionId !== sessionId) return;
    const event = data.event as LiriEvent | undefined;
    if (!event) return;
    acceptEvent(event);
  };

  sseService.on("session:event", listener);
  if (handlers.onSnapshot) {
    void applyObservation(false);
  }
  return {
    unsubscribe: () => {
      sseService.off("session:event", listener);
    },
    getCursorSeq: () => cursorSeq,
  };
}
