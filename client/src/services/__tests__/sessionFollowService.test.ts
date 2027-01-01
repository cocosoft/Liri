import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Set<(data: Record<string, unknown>) => void>>(),
  getEvents: vi.fn(),
  getObservation: vi.fn(),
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
  trajectoryService: {
    getEvents: mocks.getEvents,
    getSessionObservation: mocks.getObservation,
  },
}));

import { followSessionEvents } from "../sessionFollowService";

function emit(data: Record<string, unknown>): void {
  for (const h of [...(mocks.handlers.get("session:event") ?? [])]) h(data);
}

describe("sessionFollowService", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    mocks.getEvents.mockReset();
    mocks.getObservation.mockReset();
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

  it("Issue #1146：补洞期间到达的后续事件不丢失（pending 队列重放）", async () => {
    let resolveFetch: (value: unknown) => void = () => {};
    const deferred = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    mocks.getEvents.mockReturnValueOnce(deferred);
    const events: number[] = [];
    const handle = followSessionEvents("sid-1", {
      onEvent: (e) => events.push(e.seq),
    });
    emit({
      sessionId: "sid-1",
      event: { seq: 1, sessionId: "sid-1", type: "turn/start", data: {} },
    });
    // seq 4 触发缺口补洞（挂起中）
    emit({
      sessionId: "sid-1",
      event: { seq: 4, sessionId: "sid-1", type: "turn/end", data: {} },
    });
    // 补洞进行中到达的 seq 5 必须排队而非丢弃
    emit({
      sessionId: "sid-1",
      event: { seq: 5, sessionId: "sid-1", type: "turn/start", data: {} },
    });
    resolveFetch({
      events: [
        { seq: 2, sessionId: "sid-1", type: "user/message", data: {} },
        { seq: 3, sessionId: "sid-1", type: "assistant/text", data: {} },
        { seq: 4, sessionId: "sid-1", type: "turn/end", data: {} },
      ],
      tailSeq: 4,
      hasEarlier: false,
      hasMore: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual([1, 2, 3, 4, 5]);
    expect(handle.getCursorSeq()).toBe(5);
  });

  it("Issue #1146：缺口超过单页时依据 hasMore 继续翻页追平", async () => {
    mocks.getEvents
      .mockResolvedValueOnce({
        events: [
          { seq: 2, sessionId: "sid-1", type: "user/message", data: {} },
          { seq: 3, sessionId: "sid-1", type: "assistant/text", data: {} },
        ],
        tailSeq: 5,
        hasEarlier: false,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        events: [
          { seq: 4, sessionId: "sid-1", type: "assistant/text", data: {} },
          { seq: 5, sessionId: "sid-1", type: "turn/end", data: {} },
        ],
        tailSeq: 5,
        hasEarlier: true,
        hasMore: false,
      });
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
      event: { seq: 5, sessionId: "sid-1", type: "turn/end", data: {} },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.getEvents).toHaveBeenNthCalledWith(1, "sid-1", {
      fromSeq: 2,
      limit: 10000,
    });
    expect(mocks.getEvents).toHaveBeenNthCalledWith(2, "sid-1", {
      fromSeq: 4,
      limit: 10000,
    });
    expect(events).toEqual([1, 2, 3, 4, 5]);
    expect(handle.getCursorSeq()).toBe(5);
  });

  it("#2843 代际切换且 lastSeq 回退后，新代际事件不被旧游标丢弃", async () => {
    mocks.getObservation
      .mockResolvedValueOnce({
        observation: { generation: 1, lastSeq: 10 },
      })
      .mockResolvedValueOnce({
        observation: { generation: 2, lastSeq: 2 },
      });
    const events: number[] = [];
    let snapshots = 0;
    const handle = followSessionEvents(
      "sid-gen",
      {
        onEvent: (e) => events.push(e.seq),
        onSnapshot: () => {
          snapshots += 1;
        },
      },
      0,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toBe(1);
    emit({
      sessionId: "sid-gen",
      event: {
        seq: 11,
        generation: 1,
        sessionId: "sid-gen",
        type: "turn/start",
        data: {},
      },
    });
    expect(events).toEqual([11]);
    emit({
      sessionId: "sid-gen",
      event: {
        seq: 3,
        generation: 2,
        sessionId: "sid-gen",
        type: "assistant/text",
        data: { content: "new-gen" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(snapshots).toBe(2);
    expect(events).toEqual([11, 3]);
    expect(handle.getCursorSeq()).toBe(3);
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
