import { beforeEach, describe, expect, it, vi } from "vitest";

const httpGetMock = vi.hoisted(() => vi.fn());

vi.mock("../httpClient", () => ({
  http: {
    get: (...args: unknown[]) => httpGetMock(...args),
    post: vi.fn(),
    delete: vi.fn(),
  },
}));

import { officeApi } from "../officeApi";

describe("officeApi.listFiles", () => {
  beforeEach(() => {
    httpGetMock.mockReset();
  });

  it("ok:false 时抛出后端错误而不是返回空数组", async () => {
    httpGetMock.mockResolvedValue({
      ok: false,
      error: { code: 500, message: "status failed" },
    });
    await expect(officeApi.listFiles()).rejects.toThrow("status failed");
  });

  it("ok:false 且无 message 时抛出回退文案", async () => {
    httpGetMock.mockResolvedValue({
      ok: false,
      error: { code: 500 },
    });
    await expect(officeApi.listFiles()).rejects.toThrow("获取文档列表失败");
  });

  it("成功时返回 documents", async () => {
    httpGetMock.mockResolvedValue({
      ok: true,
      data: {
        data: {
          documents: [{ name: "a.txt", size: 1, mtime: 1, path: "/a" }],
        },
      },
    });
    await expect(officeApi.listFiles()).resolves.toEqual([
      { name: "a.txt", size: 1, mtime: 1, path: "/a" },
    ]);
  });
});
