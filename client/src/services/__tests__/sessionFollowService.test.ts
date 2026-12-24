import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Set<(data: Record<string, unknown>) => void>>(),
  getEvents: vi.fn(),
}));

vi.mock("../sseService", () => ({
  sseService: {
    on: (event: string, handler: (data: Record<string, unknown>) => void) => {
      let set = mocks.handlers.get(event);
      if (!set) {
        set = new Set();
        mocks.handlers.set(event, set);
      }
      set.add(handler);
    },
    off: (event: string, handler: (data: Record<string, unknown>) => void) => {
      mocks.handlers.get(event)?.delete(handler);
    },
  },
}));

vi.mock("../trajectoryService", () => ({
  trajectoryService: { getEvents: mocks.getEvents },
}));

import { followSessionEvents } from "../sessionFollowService";

function emit(data: Record<string, unknown>): void {
  for (const h of [...(mocks.handlers.get("session:event") ?? [])]) h(data);
}

describe("sessionFollowService", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.getEvents.mockReset();
  });

  it("连续事件按 seq 投递，重复与跨会话事件丢弃", () => {
    const events: number[] = [];
    const handle = followSessionEvents("sid-1", {
      onEvent: (e) => events.push(e.seq),
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 1, sessionId: "sid-1", type: "turn/start", data: {} },
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 2, sessionId: "sid-1", type: "user/message", data: {} },
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 2, sessionId: "sid-1", type: "user/message", data: {} },
    });
    emit({
      sessionId: "sid-2",
      event: { seq: 3, sessionId: "sid-2", type: "turn/end", data: {} },
    });
    expect(events).toEqual([1, 2]);
    expect(handle.getCursorSeq()).toBe(2);
    handle.unsubscribe();
    expect(mocks.handlers.get("session:event")?.size).toBe(0);
  });

  it("seq 缺口触发重拉切口补齐并继续", async () => {
    mocks.getEvents.mockResolvedValueOnce({
      events: [
        { seq: 2, sessionId: "sid-1", type: "user/message", data: {} },
        { seq: 3, sessionId: "sid-1", type: "assistant/text", data: {} },
        { seq: 4, sessionId: "sid-1", type: "turn/end", data: {} },
      ],
      tailSeq: 4,
      hasEarlier: false,
      hasMore: false,
    });
    const events: number[] = [];
    let resyncCount = -1;
    const handle = followSessionEvents("sid-1", {
      onEvent: (e) => events.push(e.seq),
      onResync: (n) => {
        resyncCount = n;
      },
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 1, sessionId: "sid-1", type: "turn/start", data: {} },
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 5, sessionId: "sid-1", type: "turn/start", data: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.getEvents).toHaveBeenCalledWith("sid-1", {
      fromSeq: 2,
      limit: 10000,
    });
    expect(events).toEqual([1, 2, 3, 4]);
    expect(resyncCount).toBe(3);
    expect(handle.getCursorSeq()).toBe(4);
  });
});
