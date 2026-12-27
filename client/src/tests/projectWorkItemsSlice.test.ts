import { beforeEach, describe, expect, it, vi } from "vitest";

const listMock = vi.hoisted(() => vi.fn());
const createMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());
const deleteMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/projectService", () => ({
  renameProject: vi.fn(),
  updateProjectStatus: vi.fn(),
  updateProjectPin: vi.fn(),
  listProjectWorkItems: listMock,
  createProjectWorkItem: createMock,
  updateProjectWorkItem: updateMock,
  deleteProjectWorkItem: deleteMock,
  updateProjectSortOrder: vi.fn(async () => {}),
  listProjects: vi.fn(async () => []),
}));

import { useRootStore } from "@/stores/root-store";

const item = {
  id: "wi_1",
  title: "工作项",
  status: "pending",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function seed() {
  useRootStore.setState({
    currentWorkspaceId: "proj_wi",
    worktrees: {
      ...useRootStore.getState().worktrees,
      proj_wi: {
        id: "proj_wi",
        name: "项目",
        path: "E:/tmp/proj_wi",
        workspaceSource: "user",
        workspaceType: "project",
        workItems: [],
      } as never,
    },
  });
}

describe("workspaceSlice project work items", () => {
  beforeEach(() => {
    listMock.mockReset();
    createMock.mockReset();
    updateMock.mockReset();
    deleteMock.mockReset();
    seed();
  });

  it("项目用户工作源走 /v1/projects/:id/items 而非旧 /v1/workspaces", async () => {
    listMock.mockResolvedValue([item]);
    await useRootStore.getState().openWorkspace("proj_wi");
    expect(listMock).toHaveBeenCalledWith("proj_wi");
    expect(useRootStore.getState().worktrees.proj_wi?.workItems).toHaveLength(1);

    createMock.mockResolvedValue({ ...item, id: "wi_2" });
    await useRootStore.getState().createWorkItem("新工作项");
    expect(createMock).toHaveBeenCalledWith("proj_wi", {
      title: "新工作项",
      sessionId: undefined,
    });

    await useRootStore.getState().updateWorkItemStatus("wi_2", "done");
    expect(updateMock).toHaveBeenCalledWith("proj_wi", "wi_2", {
      status: "done",
    });

    deleteMock.mockResolvedValue(true);
    await useRootStore.getState().deleteWorkItem("wi_2");
    expect(deleteMock).toHaveBeenCalledWith("proj_wi", "wi_2");
  });
});
