/**
 * Phase 0.B：移除工作区时客户端只清理本地投影，不再调用旧 `/v1/workspaces/:id`
 * （该路由会按路径物理删除工作区目录，已违反「移除注册保留用户数据」语义）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteWorkspaceMock = vi.hoisted(() =>
  vi.fn(async () => ({ success: true })),
);
vi.mock("@/services/workspaceService", () => ({
  workspaceService: { deleteWorkspace: deleteWorkspaceMock },
}));

import { useRootStore } from "@/stores/root-store";

describe("workspaceSlice.deleteWorkspace — 本地投影移除", () => {
  beforeEach(() => {
    deleteWorkspaceMock.mockClear();
  });

  it("只移除本地 worktree/最近记录，不调用旧后端物理删除接口", async () => {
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

    expect(deleteWorkspaceMock).not.toHaveBeenCalled();
    expect(useRootStore.getState().worktrees.proj_del).toBeUndefined();
    expect(useRootStore.getState().recentWorkspaceIds).not.toContain("proj_del");
    expect(useRootStore.getState().currentWorkspaceId).toBe("chat");
  });
});
