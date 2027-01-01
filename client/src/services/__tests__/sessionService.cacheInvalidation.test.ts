// 运行方式：bun run test（vitest）
/**
 * Issue #2866：sessionListCache 在 delete/rename/archive 后失效/更新，
 * 断网回退不返回已删会话或旧标题。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  del: vi.fn(),
  tryTauri: vi.fn(),
  memory: vi.fn(),
}));

vi.mock("../httpClient", () => ({
  http: {
    get: mocks.get,
    post: mocks.post,
    put: mocks.put,
    patch: mocks.patch,
    delete: mocks.del,
  },
  default: {
    get: mocks.get,
    post: mocks.post,
    put: mocks.put,
    patch: mocks.patch,
    delete: mocks.del,
  },
}));
vi.mock("../sessionTauriFallback", () => ({
  tryTauri: mocks.tryTauri,
  createMemorySessionService: mocks.memory,
}));

import { sessionService, resetSessionListCache } from "../sessionService";

const baseSession = (id: string, title: string) => ({
  id,
  title,
  createdAt: "2027-01-01T00:00:00.000Z",
  updatedAt: "2027-01-01T00:00:00.000Z",
  messageCount: 0,
  roundCount: 0,
});

const networkDown = async () => {
  throw new Error("offline");
};

describe("sessionService list fallback cache invalidation (#2866)", () => {
  beforeEach(() => {
    resetSessionListCache();
    mocks.get.mockReset();
    mocks.post.mockReset();
    mocks.put.mockReset();
    mocks.patch.mockReset();
    mocks.del.mockReset();
    mocks.tryTauri.mockReset();
    mocks.memory.mockReset();
    mocks.tryTauri.mockResolvedValue(null);
  });

  it("list 填充缓存后 delete 成功 ⇒ 断网回退不含已删会话", async () => {
    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: [baseSession("s1", "A"), baseSession("s2", "B")],
    });
    const first = await sessionService.list();
    expect(first.map((s) => s.id)).toEqual(["s1", "s2"]);

    mocks.del.mockResolvedValueOnce({ ok: true });
    await sessionService.delete("s1");

    mocks.get.mockImplementation(networkDown);
    const fallback = await sessionService.list();
    expect(fallback.map((s) => s.id)).toEqual(["s2"]);
  });

  it("list 填充缓存后 rename 成功 ⇒ 断网回退返回新标题", async () => {
    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: [baseSession("s1", "旧标题")],
    });
    await sessionService.list();

    mocks.put.mockResolvedValueOnce({ ok: true });
    await sessionService.rename("s1", "新标题");

    mocks.get.mockImplementation(networkDown);
    const fallback = await sessionService.list();
    expect(fallback).toHaveLength(1);
    expect(fallback[0].title).toBe("新标题");
  });

  it("list 填充缓存后 archive 成功 ⇒ 断网回退不含归档会话", async () => {
    mocks.get.mockResolvedValueOnce({
      ok: true,
      data: [baseSession("s1", "A"), baseSession("s2", "B")],
    });
    await sessionService.list();

    mocks.post.mockResolvedValueOnce({ ok: true, data: { ok: true } });
    await sessionService.archive("s1");

    mocks.get.mockImplementation(networkDown);
    const fallback = await sessionService.list();
    expect(fallback.map((s) => s.id)).toEqual(["s2"]);
  });
});
