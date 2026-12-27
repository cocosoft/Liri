import { beforeEach, describe, expect, it, vi } from "vitest";

const listProjectsMock = vi.hoisted(() => vi.fn());
const listProjectWorkItemsMock = vi.hoisted(() => vi.fn());
const createProjectWorkItemMock = vi.hoisted(() => vi.fn());
const updateProjectWorkItemMock = vi.hoisted(() => vi.fn());
const deleteProjectWorkItemMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/projectService", () => ({
  listProjects: listProjectsMock,
  listProjectWorkItems: listProjectWorkItemsMock,
  createProjectWorkItem: createProjectWorkItemMock,
  updateProjectWorkItem: updateProjectWorkItemMock,
  deleteProjectWorkItem: deleteProjectWorkItemMock,
  renameProject: vi.fn(),
  updateProjectStatus: vi.fn(),
  updateProjectPin: vi.fn(),
  updateProjectSortOrder: vi.fn(),
}));

import { useRootStore } from "@/stores/root-store";

describe("workspaceSlice legacy workspace cleanup (#456)", () => {
  beforeEach(() => {
    listProjectsMock.mockReset();
    listProjectWorkItemsMock.mockReset();
    createProjectWorkItemMock.mockReset();
    updateProjectWorkItemMock.mockReset();
    deleteProjectWorkItemMock.mockReset();
    useRootStore.setState({
      currentWorkspaceId: "chat",
      worktrees: {
        ...useRootStore.getState().worktrees,
        chat: {
          id: "chat",
          name: "聊天",
          path: "",
          workspaceSource: "system",
          workspaceType: "chat",
          workItems: [],
        } as never,
      },
    });
  });

  it("listWorkspaces 使用项目列表映射并按 updatedAt 倒序", async () => {
    listProjectsMock.mockResolvedValue([
      {
        id: "p1",
        name: "旧项目",
        description: "d1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "p2",
        name: "新项目",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-02-01T00:00:00.000Z",
      },
    ]);
    await useRootStore.getState().listWorkspaces();
    expect(useRootStore.getState().workspaceList.map((w) => w.id)).toEqual([
      "p2",
      "p1",
    ]);
    expect(useRootStore.getState().workspaceList[1]?.description).toBe("d1");
  });

  it("非用户工作区 openWorkspace 仅本地切换，不请求项目工作项", async () => {
    await useRootStore.getState().openWorkspace("chat");
    expect(listProjectWorkItemsMock).not.toHaveBeenCalled();
    expect(useRootStore.getState().currentWorkspaceId).toBe("chat");
    expect(useRootStore.getState().worktrees.chat?.workItems).toEqual([]);
  });

  it("不存在工作区 openWorkspace 返回明确错误且不请求项目接口", async () => {
    await useRootStore.getState().openWorkspace("missing_ws");
    expect(listProjectWorkItemsMock).not.toHaveBeenCalled();
    expect(useRootStore.getState().error).toContain("不存在");
  });

  it("非项目工作区工作项写操作全部拒绝", async () => {
    await expect(
      useRootStore.getState().createWorkItem("x"),
    ).rejects.toThrow("仅项目工作区支持工作项");
    await expect(
      useRootStore.getState().updateWorkItemStatus("wi", "done"),
    ).rejects.toThrow("仅项目工作区支持工作项");
    await expect(
      useRootStore.getState().deleteWorkItem("wi"),
    ).rejects.toThrow("仅项目工作区支持工作项");
    expect(createProjectWorkItemMock).not.toHaveBeenCalled();
    expect(updateProjectWorkItemMock).not.toHaveBeenCalled();
    expect(deleteProjectWorkItemMock).not.toHaveBeenCalled();
  });
});
