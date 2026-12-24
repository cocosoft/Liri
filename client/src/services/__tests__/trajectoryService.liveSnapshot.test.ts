import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
}));

vi.mock("../httpClient", () => ({
  http: { get: mocks.get },
}));

import { trajectoryService } from "../trajectoryService";

describe("trajectoryService liveTurnSnapshot", () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("透传服务端 liveTurnSnapshot（对象与 null）", async () => {
    const snapshot = {
      turnId: 1,
      status: 0,
      items: [
        { id: "a1", role: "assistant", content: "partial", completed: false },
      ],
    };
    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: {
        events: [],
        tailSeq: 0,
        hasEarlier: false,
        hasMore: false,
        liveTurnSnapshot: snapshot,
      },
    });
    const res = await trajectoryService.getEvents("s-live");
    expect(res.liveTurnSnapshot).toEqual(snapshot);
    expect(res.eventRevision).toBeUndefined();

    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: {
        events: [],
        tailSeq: 0,
        hasEarlier: false,
        hasMore: false,
        liveTurnSnapshot: null,
      },
    });
    const closed = await trajectoryService.getEvents("s-live");
    expect(closed.liveTurnSnapshot).toBeNull();
  });
});
