import { beforeEach, describe, expect, it, vi } from "vitest";

const streamMock = vi.hoisted(() => vi.fn());

vi.mock("../services/httpClient", () => ({
  http: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    stream: streamMock,
  },
  httpLegacy: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
  setHttpTimeout: vi.fn(),
}));

import { sessionService } from "../services/sessionService";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sessionService.searchAllEventsStream", () => {
  it("拼装查询参数并分派 partial/final 事件", async () => {
    const captured: {
      onChunk?: (data: string, eventName?: string) => void;
    } = {};
    const controller = new AbortController();
    streamMock.mockImplementation(
      async (
        path: string,
        cb: (data: string, eventName?: string) => void,
      ) => {
        expect(path).toContain("/v1/sessions/search/events/stream?");
        expect(path).toContain("q=hello");
        expect(path).toContain("limit=5");
        expect(path).toContain("kinds=message");
        captured.onChunk = cb;
        return controller;
      },
    );
    const partials: Array<{ hits: unknown[]; searchedSessions?: number }> = [];
    const finals: Array<{ total: number; hits: unknown[] }> = [];
    const errors: unknown[] = [];

    const result = await sessionService.searchAllEventsStream(
      { q: "hello", limit: 5, kinds: ["message"] },
      {
        onPartial: (payload) => partials.push(payload),
        onFinal: (payload) => finals.push(payload),
        onError: (err) => errors.push(err),
      },
    );
    expect(result).toBe(controller);

    captured.onChunk?.(
      JSON.stringify({
        type: "partial",
        hits: [
          {
            sessionId: "s1",
            seq: 3,
            type: "user/message",
            time: 1,
            surface: "current",
            snippet: "hello",
            score: 1,
          },
        ],
        searchedSessions: 2,
      }),
      "partial",
    );
    captured.onChunk?.(
      JSON.stringify({
        type: "final",
        hits: [
          {
            sessionId: "s1",
            seq: 3,
            type: "user/message",
            time: 1,
            surface: "current",
            snippet: "hello",
            score: 1,
          },
        ],
        total: 1,
        searchedSessions: 2,
      }),
      "final",
    );
    captured.onChunk?.(JSON.stringify({ error: "boom" }), "error");

    expect(partials).toHaveLength(1);
    expect(partials[0].hits).toHaveLength(1);
    expect(partials[0].searchedSessions).toBe(2);
    expect(finals).toHaveLength(1);
    expect(finals[0].total).toBe(1);
    expect(errors).toHaveLength(1);
  });
});
