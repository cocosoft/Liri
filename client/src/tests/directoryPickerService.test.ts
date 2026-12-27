import { beforeEach, describe, expect, it, vi } from "vitest";

const getMock = vi.hoisted(() => vi.fn());
const postMock = vi.hoisted(() => vi.fn());
vi.mock("../services/httpClient", () => ({
  http: { get: getMock, post: postMock },
  httpLegacy: { get: getMock, post: postMock },
}));

import {
  directoryPickerService,
  DirectoryPickerClientError,
} from "@/services/directoryPickerService";

describe("directoryPickerService", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });

  it("list 透传 path 并返回目录清单", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: { path: "/a", parent: "/", entries: [], roots: [], truncated: false },
    });
    const listing = await directoryPickerService.list("/a");
    expect(listing.path).toBe("/a");
    expect(getMock).toHaveBeenCalledWith("/v1/directory-picker/list", {
      params: { path: "/a" },
    });
  });

  it("createDirectory 调用 mkdir 并返回新路径", async () => {
    postMock.mockResolvedValue({ ok: true, data: { path: "/a/new" } });
    const created = await directoryPickerService.createDirectory("/a", "new");
    expect(created).toBe("/a/new");
    expect(postMock).toHaveBeenCalledWith("/v1/directory-picker/mkdir", {
      parentPath: "/a",
      name: "new",
    });
  });

  it("失败响应转 DirectoryPickerClientError", async () => {
    getMock.mockResolvedValue({ ok: false, error: "not-found" });
    await expect(directoryPickerService.list("/x")).rejects.toBeInstanceOf(
      DirectoryPickerClientError,
    );
  });
});
