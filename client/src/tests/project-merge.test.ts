// P2-1（2026-12-04）回归锁：后端项目与本地 worktrees 的合并口径。
import { describe, expect, it } from "vitest";
import type { ProjectListItem } from "@/services/projectService";
import {
  decideProjectRoute,
  projectToWorkspace,
  reconcileProjectCatalog,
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
      { id: "p3", status: "archived" },
    ]);
  });

  it("#2830 归档/暂停状态回写与创建入参/展示快照保留", () => {
    const backendStatus = [
      { id: "p1", name: "a", status: "paused" },
      { id: "p2", name: "b", status: "archived" },
    ] as ProjectListItem[];
    expect(
      selectProjectStatusUpdates(backendStatus, {
        p1: { status: "active" },
        p2: { status: "active" },
      }),
    ).toEqual([
      { id: "p1", status: "paused" },
      { id: "p2", status: "archived" },
    ]);
    expect(toWorkspaceCreateInput(backendStatus[0]).status).toBe("paused");
    expect(projectToWorkspace(backendStatus[1]).status).toBe("archived");
  });

  it("后端缺 status 时忽略（不把未知状态映射成两态）", () => {
    const backendStatus = [{ id: "p1", name: "a" }] as ProjectListItem[];
    expect(
      selectProjectStatusUpdates(backendStatus, { p1: { status: "active" } }),
    ).toEqual([]);
  });
});

describe("reconcileProjectCatalog", () => {
  const local = (id: string, patch: Partial<Workspace> = {}) =>
    ({ id, name: `本地-${id}`, path: "", ...patch }) as Workspace;

  it("本地独有残留项不进入目录（修复首页数量大于后端项目数）", () => {
    const catalog = reconcileProjectCatalog(
      [{ id: "p1", name: "后端项目" }],
      [local("p1"), local("wt-1789397997212-vfeyzg")],
    );
    expect(catalog.map((p) => p.id)).toEqual(["p1"]);
  });

  it("同 id 保留本地字段（重命名/置顶/完成态）", () => {
    const catalog = reconcileProjectCatalog(
      [{ id: "p1", name: "后端旧名" }],
      [local("p1", { name: "本地新名", pinned: true })],
    );
    expect(catalog[0].name).toBe("本地新名");
    expect(catalog[0].pinned).toBe(true);
  });

  it("后端 pinned 覆盖本地旧置顶状态（Phase 0.C 服务端事实源）", () => {
    const catalog = reconcileProjectCatalog(
      [{ id: "p1", name: "后端", pinned: false }],
      [local("p1", { pinned: true })],
    );
    expect(catalog[0].pinned).toBe(false);
  });

  it("本地缺失的后端项目按后端字段合成快照（含完成态与时间）", () => {
    const catalog = reconcileProjectCatalog(
      [
        {
          id: "p2",
          name: "后端新项目",
          sandboxPath: "E:/p2",
          status: "completed",
          createdAt: "2026-12-01T00:00:00Z",
        },
      ],
      [],
    );
    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({
      id: "p2",
      name: "后端新项目",
      path: "E:/p2",
      status: "completed",
      workspaceSource: "user",
      workspaceType: "project",
    });
    expect(catalog[0].createdAt).toBe(Date.parse("2026-12-01T00:00:00Z"));
  });

  it("projectToWorkspace 不把未知状态映射成第二个状态", () => {
    expect(projectToWorkspace({ id: "p3", name: "x" }).status).toBeUndefined();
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

describe("decideProjectRoute（2026-12-16 深链回退缺陷回归锁）", () => {
  const base = {
    routeProjectId: "p1",
    hasLocalProject: false,
    catalogLoading: false,
    inBackendCatalog: false,
    hasAnyLocalProject: true,
  };

  it("无路由参数 ⇒ clear", () => {
    expect(decideProjectRoute({ ...base, routeProjectId: null })).toBe("clear");
  });

  it("本地已有项目 ⇒ select", () => {
    expect(decideProjectRoute({ ...base, hasLocalProject: true })).toBe(
      "select",
    );
  });

  it("后端目录仍在加载 ⇒ wait（不得因旧 workspace 已填充而误回退）", () => {
    expect(
      decideProjectRoute({
        ...base,
        catalogLoading: true,
        hasAnyLocalProject: true,
      }),
    ).toBe("wait");
  });

  it("后端目录已含该项目（worktrees 待补全）⇒ wait", () => {
    expect(decideProjectRoute({ ...base, inBackendCatalog: true })).toBe(
      "wait",
    );
  });

  it("目录已就绪且本地/后端都查无此项目 ⇒ fallback", () => {
    expect(decideProjectRoute(base)).toBe("fallback");
  });

  it("本地为空且目录未命中 ⇒ wait（保留原行为，不提前判定不存在）", () => {
    expect(decideProjectRoute({ ...base, hasAnyLocalProject: false })).toBe(
      "wait",
    );
  });
});
