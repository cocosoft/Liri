/**
 * 项目模块首页（2026-12-05）：平铺全部项目 + 搜索 + 新建/空态。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const i18n = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: i18n.t }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const store = vi.hoisted(() => ({ chatSessions: [] as Array<Record<string, unknown>> }));
vi.mock("@/stores/root-store", () => ({
  useRootStore: (selector: (s: unknown) => unknown) => selector(store),
}));

import type { Workspace } from "@/stores/root-store/types";
import { ProjectsHome } from "../ProjectsHome";

function project(id: string, name: string, patch: Partial<Workspace> = {}) {
  return {
    id,
    name,
    path: "",
    status: "active",
    workspaceSource: "user",
    ...patch,
  } as unknown as Workspace;
}

describe("ProjectsHome", () => {
  beforeEach(() => {
    store.chatSessions = [];
  });

  it("平铺全部项目，点击卡片回调 onOpen", () => {
    const onOpen = vi.fn();
    render(
      <ProjectsHome
        projects={[project("p1", "项目甲"), project("p2", "项目乙")]}
        onOpen={onOpen}
        onCreate={() => {}}
      />,
    );

    expect(screen.getByText("项目甲")).toBeTruthy();
    expect(screen.getByText("项目乙")).toBeTruthy();
    fireEvent.click(screen.getByText("项目乙"));
    expect(onOpen).toHaveBeenCalledWith("p2");
  });

  it("搜索按名称过滤；无匹配显示提示", () => {
    render(
      <ProjectsHome
        projects={[project("p1", "Alpha"), project("p2", "Beta")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    const input = screen.getByLabelText("projects.searchPlaceholder");
    fireEvent.change(input, { target: { value: "alp" } });
    expect(screen.getByText("Alpha")).toBeTruthy();
    expect(screen.queryByText("Beta")).toBeNull();

    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.getByText("projects.noMatchQuery")).toBeTruthy();
  });

  it("无项目 ⇒ 空态主按钮触发新建", () => {
    const onCreate = vi.fn();
    render(
      <ProjectsHome projects={[]} onOpen={() => {}} onCreate={onCreate} />,
    );

    expect(screen.getByText("projects.noProjects")).toBeTruthy();
    fireEvent.click(screen.getByText("projects.createFirst"));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("显示每个项目的会话数", () => {
    store.chatSessions = [
      { id: "s1", projectId: "p1" },
      { id: "s2", projectId: "p1" },
    ];
    render(
      <ProjectsHome
        projects={[project("p1", "项目甲")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );
    expect(screen.getAllByText("projects.sessionCount").length).toBe(1);
  });

  it("后端目录加载中：显示占位而不是空态或旧数量", () => {
    const { container } = render(
      <ProjectsHome
        projects={[]}
        loading
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    expect(screen.getByText("common.loading")).toBeTruthy();
    expect(screen.queryByText("projects.noProjects")).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
  });

  it("休眠/归档项目只显示提示徽标，不阻挡打开", () => {
    const now = Date.now();
    store.chatSessions = [
      {
        id: "s1",
        projectId: "p1",
        updatedAt: new Date(now - 20 * 864e5).toISOString(),
      },
      {
        id: "s2",
        projectId: "p2",
        updatedAt: new Date(now - 40 * 864e5).toISOString(),
      },
    ];
    render(
      <ProjectsHome
        projects={[project("p1", "休眠项目"), project("p2", "归档项目")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    expect(screen.getByText("projects.dormantBadge")).toBeTruthy();
    expect(screen.getByText("projects.archived")).toBeTruthy();
    expect(screen.getByText("休眠项目")).toBeTruthy();
    expect(screen.getByText("归档项目")).toBeTruthy();
  });
});
