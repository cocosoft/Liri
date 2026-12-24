/**
 * Task 21：客户端会话事件 Follow 传输层订阅。
 *
 * 消费服务端通过 `/v1/events` 广播的 `session:event`；按 seq 去重、连续序号直接
 * 投递，缺口时通过 trajectoryService.getEvents 拉取完整事件切口补洞。
 * 本模块不持有第二套事实源，也不替代现有 chat 流。
 */
import type { LiriEvent } from "../types";
import { sseService } from "./sseService";
import { trajectoryService } from "./trajectoryService";

export interface SessionFollowHandlers {
  onEvent: (event: LiriEvent) => void;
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

  const acceptEvent = (event: LiriEvent): void => {
    if (!Number.isInteger(event.seq) || event.seq <= 0) return;
    if (event.seq <= cursorSeq) return;
    if (event.seq === cursorSeq + 1) {
      cursorSeq = event.seq;
      handlers.onEvent(event);
      return;
    }
    if (resyncing) return;
    resyncing = true;
    void trajectoryService
      .getEvents(sessionId, { recent: true, limit: 10000 })
      .then((response) => {
        const fresh = response.events
          .filter((e) => Number.isInteger(e.seq) && e.seq > cursorSeq)
          .sort((a, b) => a.seq - b.seq);
        for (const e of fresh) {
          if (e.seq <= cursorSeq) continue;
          cursorSeq = e.seq;
          handlers.onEvent(e);
        }
        if (!fresh.length && response.tailSeq > cursorSeq) {
          // 服务端窗口缺口无法用当前页补齐，下一批连续到达事件仍会触发重试
        }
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
  return {
    unsubscribe: () => {
      sseService.off("session:event", listener);
    },
    getCursorSeq: () => cursorSeq,
  };
}
