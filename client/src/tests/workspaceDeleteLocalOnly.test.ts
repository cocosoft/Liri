/**
 * Phase 0.B：移除工作区时客户端只清理本地投影，不触发后端删除请求。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

import { useRootStore } from "@/stores/root-store";

describe("workspaceSlice.deleteWorkspace — 本地投影移除", () => {
  beforeEach(() => {
    fetchMock.mockClear();
  });

  it("只移除本地 worktree/最近记录，不触发任何网络请求", async () => {
    useRootStore.setState({
      currentWorkspaceId: "proj_del",
      recentWorkspaceIds: ["proj_del", "chat"],
      worktrees: {
        ...useRootStore.getState().worktrees,
        proj_del: {
          id: "proj_del",
          name: "待移除项目",
          path: "E:/tmp/proj_del",
          workspaceSource: "user",
          workspaceType: "project",
        } as never,
      },
    });

    await useRootStore.getState().deleteWorkspace("proj_del");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useRootStore.getState().worktrees.proj_del).toBeUndefined();
    expect(useRootStore.getState().recentWorkspaceIds).not.toContain("proj_del");
    expect(useRootStore.getState().currentWorkspaceId).toBe("chat");
  });
});
