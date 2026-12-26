/**
 * Phase 2.4：客户端工作区只读文件服务（对接 /v1/sessions/:id/workspace-files/*）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const getMock = vi.hoisted(() => vi.fn());
vi.mock("../services/httpClient", () => ({
  http: { get: getMock },
  httpLegacy: { get: getMock },
}));

import {
  decodeWorkspaceFileBytes,
  workspaceFilesService,
} from "@/services/workspaceFilesService";

describe("workspaceFilesService", () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  it("stat 编码 path 并返回元数据", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: { absolutePath: "/ws/a.ts", version: "v1", bytes: 3 },
    });
    const stat = await workspaceFilesService.stat("s1", "src/a b.ts");
    expect(stat.bytes).toBe(3);
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/stat?path=src%2Fa+b.ts",
    );
  });

  it("read 透传 offset/limit 分页参数", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: {
        absolutePath: "/ws/a.ts",
        version: "v1",
        bytes: 10,
        offset: 2,
        text: "line2",
        lines: 1,
        eof: false,
      },
    });
    const page = await workspaceFilesService.read("s1", "a.ts", {
      offset: 2,
      limit: 10,
    });
    expect(page.text).toBe("line2");
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/read?path=a.ts&offset=2&limit=10",
    );
  });

  it("readBytes 返回 base64 并提供解码工具", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: {
        absolutePath: "/ws/b.bin",
        version: "v1",
        bytes: 2,
        offset: 0,
        eof: true,
        encoding: "base64",
        dataBase64: "AQI=",
      },
    });
    const payload = await workspaceFilesService.readBytes("s1", "b.bin");
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/read-bytes?path=b.bin",
    );
    expect(Array.from(decodeWorkspaceFileBytes(payload))).toEqual([1, 2]);
  });

  it("list/search 构造查询串并返回结果", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: { path: "src", entries: [], truncated: false },
    });
    await workspaceFilesService.list("s1", "src");
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/list?path=src",
    );

    getMock.mockResolvedValue({
      ok: true,
      data: { matches: [], truncated: false },
    });
    await workspaceFilesService.search("s1", "a b", {
      limit: 5,
      includeHidden: true,
      respectGitignore: false,
    });
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/search?q=a+b&limit=5&includeHidden=true&respectGitignore=false",
    );
  });

  it("changes 透传 path 与 since 版本指纹", async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: { path: "src", version: "v2", changed: true, truncated: false },
    });
    const result = await workspaceFilesService.changes("s1", "src", "v1");
    expect(result.changed).toBe(true);
    expect(getMock).toHaveBeenCalledWith(
      "/v1/sessions/s1/workspace-files/changes?path=src&since=v1",
    );
  });

  it("失败响应转换为 WorkspaceFilesError", async () => {
    getMock.mockResolvedValue({ ok: false, error: "outside-workspace" });
    await expect(
      workspaceFilesService.read("s1", "../secret"),
    ).rejects.toMatchObject({ name: "WorkspaceFilesError" });
  });
});
