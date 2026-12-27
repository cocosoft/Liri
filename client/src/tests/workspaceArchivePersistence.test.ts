/**
 * Phase 4.1/4.2：项目归档/恢复持久化到后端（失败回滚）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateProjectStatusMock = vi.hoisted(() =>
  vi.fn(async (_id: string, _status: string) => {}),
);
vi.mock("@/services/projectService", () => ({
  renameProject: vi.fn(),
  updateProjectStatus: updateProjectStatusMock,
  updateProjectPin: vi.fn(),
  listProjectWorkItems: vi.fn(async () => []),
  createProjectWorkItem: vi.fn(),
  updateProjectWorkItem: vi.fn(),
  deleteProjectWorkItem: vi.fn(async () => true),
  updateProjectSortOrder: vi.fn(async () => {}),
  listProjects: vi.fn(async () => []),
}));

import { useRootStore } from "@/stores/root-store";

function seed(status: "active" | "archived") {
  useRootStore.setState({
    worktrees: {
      ...useRootStore.getState().worktrees,
      proj_archive: {
        id: "proj_archive",
        name: "归档测试",
        path: "E:/tmp/proj_archive",
        status,
        workspaceSource: "user",
        workspaceType: "project",
      } as never,
    },
  });
}

describe("workspaceSlice archive/unarchive", () => {
  beforeEach(() => {
    updateProjectStatusMock.mockReset();
  });

  it("归档：乐观更新为 archived 并持久化；恢复为 active", async () => {
    seed("active");
    await useRootStore.getState().archiveWorkspace("proj_archive");
    expect(useRootStore.getState().worktrees.proj_archive?.status).toBe(
      "archived",
    );
    expect(updateProjectStatusMock).toHaveBeenCalledWith(
      "proj_archive",
      "archived",
    );

    updateProjectStatusMock.mockClear();
    await useRootStore.getState().unarchiveWorkspace("proj_archive");
    expect(useRootStore.getState().worktrees.proj_archive?.status).toBe(
      "active",
    );
    expect(updateProjectStatusMock).toHaveBeenCalledWith(
      "proj_archive",
      "active",
    );
  });

  it("归档持久化失败：回滚本地状态", async () => {
    seed("active");
    updateProjectStatusMock.mockRejectedValueOnce(new Error("network down"));
    await useRootStore.getState().archiveWorkspace("proj_archive");
    expect(useRootStore.getState().worktrees.proj_archive?.status).toBe(
      "active",
    );
  });
});
