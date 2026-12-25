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

  const applyObservation = async (resync: boolean): Promise<void> => {
    if (resyncing && !resync) return;
    resyncing = true;
    try {
      const opening = await trajectoryService.getSessionObservation(sessionId);
      const openingSeq = opening.observation.lastSeq;
      if (!resync && openingSeq < cursorSeq) return;
      if (opening.observation.generation !== undefined) {
        generation = opening.observation.generation;
      }
      cursorSeq = Math.max(cursorSeq, openingSeq);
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
    }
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
      void applyObservation(true);
      return;
    }
    if (event.seq <= cursorSeq) return;
    if (event.seq === cursorSeq + 1) {
      cursorSeq = event.seq;
      handlers.onEvent(event);
      return;
    }
    if (resyncing) return;
    resyncing = true;
    void trajectoryService
      .getEvents(sessionId, { fromSeq: cursorSeq + 1, limit: 10000 })
      .then((response) => {
        const fresh = response.events
          .filter((e) => Number.isInteger(e.seq) && e.seq > cursorSeq)
          .sort((a, b) => a.seq - b.seq);
        for (const e of fresh) {
          if (e.seq <= cursorSeq) continue;
          cursorSeq = e.seq;
          handlers.onEvent(e);
        }
        // fromSeq=cursor+1 精确定位缺口起始；若仍有更多缺口，后续事件到达会再次触发重试
        handlers.onResync?.(fresh.length);
      })
      .catch((err: unknown) => {
        handlers.onError?.(err);
      })
      .finally(() => {
        resyncing = false;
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
