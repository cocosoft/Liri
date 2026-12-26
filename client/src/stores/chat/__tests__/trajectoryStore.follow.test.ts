import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LiriEvent } from "@/types";

const mocks = vi.hoisted(() => ({
  getEvents: vi.fn(),
  follow: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("@/services/trajectoryService", () => ({
  trajectoryService: { getEvents: mocks.getEvents },
}));

vi.mock("@/services/sessionFollowService", () => ({
  followSessionEvents: mocks.follow,
}));

import { useTrajectoryStore } from "../trajectoryStore";

function mkEvent(seq: number): LiriEvent {
  return {
    type: "assistant/text",
    seq,
    time: 1000 + seq,
    sessionId: "s1",
    data: { content: `e${seq}` },
  } as unknown as LiriEvent;
}

describe("trajectoryStore Follow SSE 消费", () => {
  beforeEach(() => {
    useTrajectoryStore.getState().reset();
    mocks.getEvents.mockReset();
    mocks.follow.mockReset();
    mocks.unsubscribe.mockReset();
    mocks.follow.mockReturnValue({
      unsubscribe: mocks.unsubscribe,
      getCursorSeq: () => 2,
    });
  });

  it("loadEvents 后订阅 session:event，收到事件追加到轨迹并去重；reset 取消订阅", async () => {
    mocks.getEvents.mockResolvedValueOnce({
      events: [mkEvent(1), mkEvent(2)],
      tailSeq: 2,
      hasMore: false,
      hasEarlier: false,
    });
    let onEvent: ((event: LiriEvent) => void) | undefined;
    mocks.follow.mockImplementation(
      (_sid: string, handlers: { onEvent: (e: LiriEvent) => void }) => {
        onEvent = handlers.onEvent;
        return { unsubscribe: mocks.unsubscribe, getCursorSeq: () => 2 };
      },
    );
    await useTrajectoryStore.getState().loadEvents("s1");
    expect(mocks.follow).toHaveBeenCalledWith("s1", expect.any(Object), 2);
    onEvent?.(mkEvent(3));
    onEvent?.(mkEvent(3));
    expect(useTrajectoryStore.getState().events.map((e) => e.seq)).toEqual([
      1, 2, 3,
    ]);
    expect(useTrajectoryStore.getState().liveTailSeq).toBe(3);

    useTrajectoryStore.getState().reset();
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    onEvent?.(mkEvent(4));
    expect(useTrajectoryStore.getState().events).toEqual([]);
  });

  it("快速切换会话：新请求不被 loading 拦截，旧会话响应晚到不覆盖", async () => {
    let resolveA!: (value: unknown) => void;
    let resolveB!: (value: unknown) => void;
    mocks.getEvents
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveB = resolve;
          }),
      );

    const loadA = useTrajectoryStore.getState().loadEvents("s1");
    const loadB = useTrajectoryStore.getState().loadEvents("s2");
    expect(mocks.getEvents).toHaveBeenCalledTimes(2);

    resolveB({
      events: [mkEvent(20)],
      tailSeq: 20,
      hasMore: false,
      hasEarlier: false,
    });
    await loadB;
    expect(useTrajectoryStore.getState().sessionId).toBe("s2");
    expect(useTrajectoryStore.getState().events.map((e) => e.seq)).toEqual([
      20,
    ]);

    resolveA({
      events: [mkEvent(10)],
      tailSeq: 10,
      hasMore: false,
      hasEarlier: false,
    });
    await loadA;
    expect(useTrajectoryStore.getState().sessionId).toBe("s2");
    expect(useTrajectoryStore.getState().events.map((e) => e.seq)).toEqual([
      20,
    ]);
    expect(mocks.follow).toHaveBeenCalledTimes(1);
    expect(mocks.follow).toHaveBeenCalledWith("s2", expect.any(Object), 20);
  });
});
