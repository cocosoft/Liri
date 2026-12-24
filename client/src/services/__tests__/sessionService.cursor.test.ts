import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("../httpClient", () => ({
  http: { get: mocks.get },
  default: { get: mocks.get },
}));

import { sessionService } from "../sessionService";

describe("sessionService.loadConversation stable cursor", () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("透传 cursor 请求并返回 nextCursor / projectionRevision", async () => {
    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: {
        messages: [{ id: "u1", role: "user", content: "hi", timestamp: 1 }],
        hasMore: true,
        nextCursor: "cursor-next",
        projectionRevision: "1:10:5",
      },
    });
    const result = await sessionService.loadConversation("s-cursor", {
      limit: 10,
      cursor: "cursor-0",
      maxVisible: 5,
    });
    expect(mocks.get).toHaveBeenCalled();
    const url = String(mocks.get.mock.calls[0]?.[0] ?? "");
    expect(url).toContain("cursor=cursor-0");
    expect(url).toContain("limit=10");
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe("cursor-next");
    expect(result.projectionRevision).toBe("1:10:5");
  });
});
