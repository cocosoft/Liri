// P2-1（2026-12-04）回归锁：后端项目与本地 worktrees 的合并口径。
import { describe, expect, it } from "vitest";
import type { ProjectListItem } from "@/services/projectService";
import {
  selectMissingProjects,
  selectProjectStatusUpdates,
  sortProjectsByRecentSession,
  toWorkspaceCreateInput,
} from "@/utils/projectMerge";
import type { Workspace } from "@/stores/root-store/types";

const backend: ProjectListItem[] = [
  { id: "p1", name: "已有项目", sandboxPath: "E:/p1" },
  { id: "p2", name: "后端新项目", description: "来自后端" },
];

describe("selectMissingProjects", () => {
  it("只返回本地不存在的 id，不覆盖已有项", () => {
    const missing = selectMissingProjects(backend, new Set(["p1"]));
    expect(missing.map((p) => p.id)).toEqual(["p2"]);
  });

  it("本地已包含全部 id 时返回空数组", () => {
    expect(selectMissingProjects(backend, new Set(["p1", "p2"]))).toEqual([]);
  });
});

describe("toWorkspaceCreateInput", () => {
  it("统一 workspaceSource/type，并回退空路径", () => {
    expect(toWorkspaceCreateInput(backend[0])).toEqual({
      id: "p1",
      name: "已有项目",
      description: undefined,
      path: "E:/p1",
      workspaceSource: "user",
      workspaceType: "project",
    });
    expect(toWorkspaceCreateInput(backend[1]).path).toBe("");
  });
});

describe("selectProjectStatusUpdates", () => {
  it("只返回本地已存在且状态不同的项目", () => {
    const backendStatus = [
      { id: "p1", name: "a", status: "completed" },
      { id: "p2", name: "b", status: "completed" },
      { id: "p3", name: "c", status: "archived" },
      { id: "p4", name: "d", status: "active" },
    ] as ProjectListItem[];
    const worktrees = {
      p1: { status: "active" as const },
      p2: { status: "completed" as const },
      p3: { status: "active" as const },
      p5: { status: "active" as const },
    };

    expect(selectProjectStatusUpdates(backendStatus, worktrees)).toEqual([
      { id: "p1", status: "completed" },
    ]);
  });

  it("后端缺 status 时忽略（不把未知状态映射成两态）", () => {
    const backendStatus = [
      { id: "p1", name: "a" },
    ] as ProjectListItem[];
    expect(
      selectProjectStatusUpdates(backendStatus, { p1: { status: "active" } }),
    ).toEqual([]);
  });
});

describe("sortProjectsByRecentSession", () => {
  const projects = ["p1", "p2", "p3"].map(
    (id) => ({ id, name: id, path: "" }) as unknown as Workspace,
  );

  it("最近会话时间降序；同分（含无会话）用 id 稳定兜底", () => {
    const sorted = sortProjectsByRecentSession(projects, [
      { projectId: "p1", updatedAt: "2026-12-01T00:00:00Z" },
      { projectId: "p2", updatedAt: "2026-12-03T00:00:00Z" },
    ]);
    expect(sorted.map((p) => p.id)).toEqual(["p2", "p1", "p3"]);
  });
});
