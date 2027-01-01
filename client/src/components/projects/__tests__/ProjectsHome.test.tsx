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
    const { container } = render(
      <ProjectsHome
        projects={[project("p1", "Alpha"), project("p2", "Beta")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    const input = screen.getByLabelText("projects.searchPlaceholder");
    fireEvent.change(input, { target: { value: "alp" } });
    // P1-2：命中片段被高亮（Alp 在 mark 内），卡片名称仍完整显示
    expect(screen.getByText("Alp")).toBeTruthy();
    expect(container.textContent).toContain("Alpha");
    expect(screen.queryByText("Beta")).toBeNull();

    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.getByText("projects.noMatchQuery")).toBeTruthy();
  });

  it("搜索只命中会话标题 ⇒ 展示命中会话行并高亮片段", () => {
    store.chatSessions = [
      { id: "s1", projectId: "p1", title: "季度汇报材料" },
    ];
    const { container } = render(
      <ProjectsHome
        projects={[project("p1", "Alpha"), project("p2", "Beta")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    const input = screen.getByLabelText("projects.searchPlaceholder");
    fireEvent.change(input, { target: { value: "季度" } });

    expect(container.textContent).toContain("Alpha");
    expect(screen.queryByText("Beta")).toBeNull();
    const mark = container.querySelector("mark");
    expect(mark?.textContent).toBe("季度");
    expect(mark?.closest("p")?.textContent).toContain(
      "projects.matchedSessionPrefix",
    );
    expect(mark?.closest("p")?.textContent).toContain("汇报材料");
  });

  it("搜索框支持清除按钮与 Esc 清空，并展示结果计数", () => {
    render(
      <ProjectsHome
        projects={[project("p1", "Alpha"), project("p2", "Beta")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    const input = screen.getByLabelText(
      "projects.searchPlaceholder",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alp" } });
    expect(input.value).toBe("alp");
    expect(screen.getByLabelText("projects.clearSearch")).toBeTruthy();
    expect(screen.getByText("projects.searchCount")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("projects.clearSearch"));
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "alp" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
  });

  it("排序：默认置顶优先 + 最近活跃，可切换名称排序", () => {
    const { container } = render(
      <ProjectsHome
        projects={[
          project("p1", "Beta", { updatedAt: 200 }),
          project("p2", "Alpha", { updatedAt: 100 }),
          project("p3", "PinnedOld", { updatedAt: 1, pinned: true }),
        ]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );
    const names = () =>
      [...container.querySelectorAll(".group span[title]")].map((el) =>
        el.getAttribute("title"),
      );
    expect(names()).toEqual(["PinnedOld", "Beta", "Alpha"]);

    fireEvent.click(screen.getByTitle("projects.sortByName"));
    expect(names()).toEqual(["PinnedOld", "Alpha", "Beta"]);
  });

  it("点击放大镜图标聚焦搜索框", () => {
    const { container } = render(
      <ProjectsHome
        projects={[project("p1", "Alpha")]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    const input = screen.getByLabelText(
      "projects.searchPlaceholder",
    ) as HTMLInputElement;
    expect(document.activeElement).not.toBe(input);

    // 放大镜为装饰图标（aria-hidden），点击后把焦点交给搜索框
    const icon = container.querySelector('[aria-hidden="true"].cursor-text');
    expect(icon).toBeTruthy();
    fireEvent.click(icon!);
    expect(document.activeElement).toBe(input);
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

  it("描述与标题相同/仅重复标题时不重复展示；有 updatedAt 时展示最近活跃", () => {
    render(
      <ProjectsHome
        projects={[
          project("p1", "请继续", {
            description: "请继续 请继续 请继续",
            updatedAt: Date.now() - 60_000,
          }),
          project("p2", "标题", { description: "标题" }),
          project("p3", "标题甲", { description: "标题甲：补充说明" }),
        ]}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );
    // p1/p2 描述为纯标题重复 ⇒ 隐藏；p3 描述含额外信息 ⇒ 保留
    expect(screen.queryByText("请继续 请继续 请继续")).toBeNull();
    expect(screen.getAllByText("标题").length).toBe(1);
    expect(screen.getByText("标题甲：补充说明")).toBeTruthy();
    expect(screen.getByText("projects.lastActive")).toBeTruthy();
  });

  it("读取工作区账本在多工作区视图按账本顺序展示会话并可打开", () => {
    store.chatSessions = [
      { id: "s1", projectId: "p1", title: "旧会话", updatedAt: 100 },
      { id: "s2", projectId: "p1", title: "新会话", updatedAt: 200 },
    ];
    const onOpenSession = vi.fn();
    const { container } = render(
      <ProjectsHome
        projects={[project("p1", "Alpha"), project("p2", "Beta")]}
        sessionLedger={{ p1: ["s2", "s1"], p2: [] }}
        onOpenSession={onOpenSession}
        onOpen={() => {}}
        onCreate={() => {}}
      />,
    );

    fireEvent.click(screen.getByText("projects.viewWorkspaces"));
    const rows = [...container.querySelectorAll("[data-session-id]")];
    expect(rows.map((el) => el.getAttribute("data-session-id"))).toEqual([
      "s2",
      "s1",
    ]);
    fireEvent.click(rows[0]!);
    expect(onOpenSession).toHaveBeenCalledWith("p1", "s2");
    expect(screen.getByText("projects.noSessionsInWorkspace")).toBeTruthy();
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

  it("手动排序：按 sortOrder 展示，上移调用 onReorder", () => {
    const onReorder = vi.fn();
    const { container } = render(
      <ProjectsHome
        projects={[
          project("p1", "Alpha", { sortOrder: 2 }),
          project("p2", "Beta", { sortOrder: 1 }),
        ]}
        onOpen={() => {}}
        onCreate={() => {}}
        onReorder={onReorder}
      />,
    );
    fireEvent.click(screen.getByText("projects.sortManualShort"));
    const names = () =>
      [...container.querySelectorAll(".group span[title]")].map((el) =>
        el.getAttribute("title"),
      );
    expect(names()).toEqual(["Beta", "Alpha"]);
    fireEvent.click(screen.getAllByLabelText("projects.moveUp")[1]!);
    expect(onReorder).toHaveBeenCalledWith(["p1", "p2"]);
  });

  it("状态筛选：全部/进行中/已完成/已归档，并提供归档/恢复操作", () => {
    const onArchive = vi.fn();
    const onRestore = vi.fn();
    render(
      <ProjectsHome
        projects={[
          project("p1", "活跃项目", { status: "active" }),
          project("p2", "完成项目", { status: "completed" }),
          project("p3", "归档项目", { status: "archived" }),
        ]}
        onOpen={() => {}}
        onCreate={() => {}}
        onArchive={onArchive}
        onRestore={onRestore}
      />,
    );

    expect(screen.getByText("活跃项目")).toBeTruthy();
    expect(screen.getByText("完成项目")).toBeTruthy();
    expect(screen.getByText("归档项目")).toBeTruthy();

    fireEvent.click(screen.getByText("projects.filterArchived"));
    expect(screen.queryByText("活跃项目")).toBeNull();
    expect(screen.getByText("归档项目")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("projects.restoreProject"));
    expect(onRestore).toHaveBeenCalledWith("p3");

    fireEvent.click(screen.getByText("projects.filterActive"));
    expect(screen.getByText("活跃项目")).toBeTruthy();
    expect(screen.queryByText("归档项目")).toBeNull();
    fireEvent.click(screen.getByLabelText("projects.archiveProject"));
    expect(onArchive).toHaveBeenCalledWith("p1");

    fireEvent.click(screen.getByText("projects.filterCompleted"));
    expect(screen.getByText("完成项目")).toBeTruthy();
    expect(screen.queryByText("活跃项目")).toBeNull();
  });
});
