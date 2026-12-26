import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.stubGlobal("fetch", fetchMock);

import { migrateLegacyData } from "@/services/projectArtifactService";

describe("migrateLegacyData", () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
  });

  it("只迁移用户项目工作区，过滤系统模块工作区", async () => {
    localStorage.setItem(
      "liri-root-store",
      JSON.stringify({
        state: {
          worktrees: {
            chat: {
              id: "chat",
              name: "聊天",
              path: "",
              workspaceSource: "system",
              workspaceType: "chat",
            },
            media: {
              id: "media",
              name: "媒体",
              path: "",
              workspaceSource: "system",
              workspaceType: "module",
            },
            proj_1: {
              id: "proj_1",
              name: "项目甲",
              path: "E:/tmp/proj_1",
              workspaceSource: "user",
              workspaceType: "project",
            },
          },
        },
      }),
    );
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        files: { copied: 0, skipped: 0 },
        worktrees: { created: 1, skipped: 0 },
      }),
    });

    const result = await migrateLegacyData();
    expect(result?.worktrees.created).toBe(1);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.worktrees).toEqual([
      {
        id: "proj_1",
        name: "项目甲",
        path: "E:/tmp/proj_1",
        description: undefined,
      },
    ]);
    expect(localStorage.getItem("liri-project-migration-v8-done")).toBe("1");
  });

  it("已迁移过 ⇒ 不再请求", async () => {
    localStorage.setItem("liri-project-migration-v8-done", "1");
    expect(await migrateLegacyData()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
