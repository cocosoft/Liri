import { describe, expect, it, vi } from "vitest";
import {
  requestEventSearchStreamPage,
  type EventSearchStreamPageHit,
} from "../utils/eventSearchStreamPage";

function hit(seq: number, score = 1): EventSearchStreamPageHit {
  return {
    sessionId: "s1",
    seq,
    type: "user/message",
    snippet: `hit-${seq}`,
    score,
  };
}

describe("requestEventSearchStreamPage", () => {
  it("携带 cursor 请求 SSE，忽略 partial 并解析 final 分页", async () => {
    const controller = new AbortController();
    const calls: Array<{ opts: unknown; handlers: unknown }> = [];
    const onController = vi.fn();
    const stream = vi.fn(async (opts: unknown, handlers: any) => {
      calls.push({ opts, handlers });
      handlers.onPartial({ hits: [hit(1)], searchedSessions: 2 });
      handlers.onFinal({
        hits: [hit(2), hit(3)],
        total: 10,
        nextCursor: "cursor-2",
        staleCursor: false,
      });
      return controller;
    });

    const result = await requestEventSearchStreamPage({
      q: "hello",
      cursor: "cursor-1",
      limit: 5,
      searchAllEventsStream: stream,
      onController,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.opts).toEqual({
      q: "hello",
      cursor: "cursor-1",
      limit: 5,
    });
    expect(result.hits.map((h) => h.seq)).toEqual([2, 3]);
    expect(result.total).toBe(10);
    expect(result.nextCursor).toBe("cursor-2");
    expect(result.staleCursor).toBe(false);
    expect(onController).toHaveBeenCalledWith(controller);
  });

  it("流错误时 reject，交由调用方回退同步", async () => {
    const stream = vi.fn(async (_opts: unknown, handlers: any) => {
      handlers.onError(new Error("stream down"));
      return new AbortController();
    });
    await expect(
      requestEventSearchStreamPage({
        q: "hello",
        cursor: "cursor-1",
        searchAllEventsStream: stream,
      }),
    ).rejects.toThrow("stream down");
  });
});
