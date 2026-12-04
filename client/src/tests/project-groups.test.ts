// P2-1（2026-12-04）回归锁：项目列表分组边界（置顶 / 天 / 周 / 休眠 / 归档）。
import { describe, expect, it } from "vitest";
import type { Workspace } from "@/stores/root-store/types";
import { groupProjects } from "@/utils/projectGrouping";

const NOW = Date.UTC(2026, 11, 4, 0, 0, 0);
const DAY = 1000 * 60 * 60 * 24;
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

function project(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: id,
    path: "",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as unknown as Workspace;
}

const sessions: Record<string, Array<{ updatedAt?: string }>> = {
  pToday: [{ updatedAt: iso(0.1) }],
  pWeek: [{ updatedAt: iso(3) }],
  pDormant: [{ updatedAt: iso(15) }],
  pArchived: [{ updatedAt: iso(40) }],
  pPinned: [{ updatedAt: iso(40) }],
  pCompleted: [{ updatedAt: iso(40) }],
};

const projects = [
  project("pPinned", { pinned: true }),
  project("pToday"),
  project("pWeek"),
  project("pDormant"),
  project("pArchived"),
  project("pCompleted", { status: "completed" }),
  project("pNoSession", { createdAt: NOW - 2 * DAY }),
  project("pNoSessionOld", { createdAt: NOW - 40 * DAY }),
];

const groups = groupProjects(projects, {
  now: NOW,
  sessionsOfProject: (id) => sessions[id] ?? [],
  sessionTs: (session) =>
    session.updatedAt ? Date.parse(session.updatedAt) : 0,
});

describe("groupProjects", () => {
  it("置顶单独分组", () => {
    expect(groups.pinnedProjects.map((p) => p.id)).toEqual(["pPinned"]);
  });

  it("今天 / 本周按最近会话时间分组", () => {
    expect(groups.todayProjects.map((p) => p.id)).toContain("pToday");
    expect(groups.weekProjects.map((p) => p.id)).toContain("pWeek");
  });

  it("8–30 天进入休眠，超过 30 天进入归档", () => {
    expect(groups.dormantProjects.map((p) => p.id)).toEqual(["pDormant"]);
    expect(groups.archivedProjects.map((p) => p.id)).toEqual(["pArchived"]);
  });

  it("完结项目豁免休眠", () => {
    expect(groups.earlierProjects.map((p) => p.id)).toContain("pCompleted");
    expect(groups.dormantProjects.some((p) => p.id === "pCompleted")).toBe(
      false,
    );
  });

  it("无会话项目按创建时间归组", () => {
    expect(groups.weekProjects.map((p) => p.id)).toContain("pNoSession");
    expect(groups.earlierProjects.map((p) => p.id)).toContain("pNoSessionOld");
  });
});
