/**
 * Phase 0.C：项目置顶必须持久化到后端（旧实现只改前端 zustand，刷新即丢）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateProjectPinMock = vi.hoisted(() =>
  vi.fn(
    async (
      _id: string,
      _pinned: boolean,
      _expectedUpdatedAt?: string,
    ): Promise<string | undefined> => undefined,
  ),
);
vi.mock("@/services/projectService", () => ({
  renameProject: vi.fn(),
  updateProjectStatus: vi.fn(),
  updateProjectPin: updateProjectPinMock,
  listProjectWorkItems: vi.fn(async () => []),
  createProjectWorkItem: vi.fn(),
  updateProjectWorkItem: vi.fn(),
  deleteProjectWorkItem: vi.fn(async () => true),
  updateProjectSortOrder: vi.fn(async () => {}),
  listProjects: vi.fn(async () => []),
}));

import { useRootStore } from "@/stores/root-store";

function seed(pinned: boolean) {
  useRootStore.setState({
    worktrees: {
      ...useRootStore.getState().worktrees,
      proj_pin: {
        id: "proj_pin",
        name: "置顶项目",
        path: "E:/tmp/proj_pin",
        workspaceSource: "user",
        workspaceType: "project",
        pinned,
      } as never,
    },
  });
}

describe("workspaceSlice.togglePinWorkspace — 后端持久化", () => {
  beforeEach(() => {
    updateProjectPinMock.mockClear();
  });

  it("切换置顶：乐观更新本地并调用后端持久化", async () => {
    seed(false);
    await useRootStore.getState().togglePinWorkspace("proj_pin");

    expect(useRootStore.getState().worktrees.proj_pin?.pinned).toBe(true);
    expect(updateProjectPinMock).toHaveBeenCalledWith("proj_pin", true);
  });

  it("携带 remoteUpdatedAt 作为乐观并发基线，并回写新 updatedAt", async () => {
    seed(false);
    useRootStore.setState({
      worktrees: {
        ...useRootStore.getState().worktrees,
        proj_pin: {
          ...useRootStore.getState().worktrees.proj_pin!,
          remoteUpdatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    updateProjectPinMock.mockResolvedValueOnce("2026-01-01T00:00:01.000Z");
    await useRootStore.getState().togglePinWorkspace("proj_pin");
    expect(updateProjectPinMock).toHaveBeenCalledWith(
      "proj_pin",
      true,
      "2026-01-01T00:00:00.000Z",
    );
    expect(
      useRootStore.getState().worktrees.proj_pin?.remoteUpdatedAt,
    ).toBe("2026-01-01T00:00:01.000Z");
  });

  it("后端持久化失败：回滚本地置顶状态", async () => {
    seed(false);
    updateProjectPinMock.mockRejectedValueOnce(new Error("network down"));

    await useRootStore.getState().togglePinWorkspace("proj_pin");

    expect(useRootStore.getState().worktrees.proj_pin?.pinned).toBe(false);
  });
});
