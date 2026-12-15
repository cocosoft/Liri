/**
 * 项目详情中栏头部 + 操作菜单（P0-2/P0-3 复核，2026-12-16）：
 * - 「⋮」打开项目操作菜单（非直接删除），菜单具备 role=menu / menuitem 与键盘导航；
 * - Escape 关闭菜单，触发按钮带 aria-haspopup / aria-expanded；
 * - 删除动作需在菜单内点击后才回调 onRequestDelete。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import type { Workspace } from "@/stores/root-store/types";
import { ProjectHeader } from "../ProjectHeader";

function project(patch: Partial<Workspace> = {}): Workspace {
  return {
    id: "p1",
    name: "Alpha",
    path: "",
    status: "active",
    workspaceSource: "user",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  } as unknown as Workspace;
}

function renderHeader(overrides: Partial<Parameters<typeof ProjectHeader>[0]> = {}) {
  const onRequestDelete = vi.fn();
  const onRename = vi.fn();
  const onBack = vi.fn();
  const utils = render(
    <ProjectHeader
      project={project()}
      rightPanelOpen={false}
      onToggleRightPanel={() => {}}
      onBack={onBack}
      editing={false}
      editName=""
      onEditNameChange={() => {}}
      onSubmitRename={() => {}}
      onCancelRename={() => {}}
      onRename={onRename}
      onRequestRelocate={() => {}}
      onToggleAutonomy={() => {}}
      onToggleComplete={() => {}}
      onTogglePin={() => {}}
      onUndoCreate={() => {}}
      onRequestDelete={onRequestDelete}
      {...overrides}
    />,
  );
  return { ...utils, onRequestDelete, onRename, onBack };
}

describe("ProjectHeader 操作菜单（P0-2/P0-3）", () => {
  it("「⋮」打开项目操作菜单而非直接删除；键盘可导航并 Escape 关闭", () => {
    const { onRequestDelete } = renderHeader();
    const trigger = screen.getByLabelText("projects.projectActions");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = screen.getByRole("menu");
    expect(menu).toBeTruthy();
    const items = screen.getAllByRole("menuitem");
    expect(items.length).toBeGreaterThanOrEqual(5);
    expect(onRequestDelete).not.toHaveBeenCalled();

    // 键盘导航：ArrowDown 从第一项移到第二项
    const first = items[0] as HTMLButtonElement;
    first.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("点击菜单内「删除」才触发 onRequestDelete 并关闭菜单", () => {
    const { onRequestDelete } = renderHeader();
    fireEvent.click(screen.getByLabelText("projects.projectActions"));
    fireEvent.click(screen.getByText("common.delete"));
    expect(onRequestDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("重命名进入内联编辑，Enter 提交、Escape 取消", () => {
    const onSubmitRename = vi.fn();
    const onCancelRename = vi.fn();
    const { onRename } = renderHeader({ onSubmitRename, onCancelRename });
    fireEvent.click(screen.getByLabelText("projects.projectActions"));
    fireEvent.click(screen.getByText("projects.rename"));
    expect(onRename).toHaveBeenCalledTimes(1);

    const { rerender } = render(
      <ProjectHeader
        project={project()}
        rightPanelOpen={false}
        onToggleRightPanel={() => {}}
        onBack={() => {}}
        editing
        editName="New"
        onEditNameChange={() => {}}
        onSubmitRename={onSubmitRename}
        onCancelRename={onCancelRename}
        onRename={() => {}}
        onRequestRelocate={() => {}}
        onToggleAutonomy={() => {}}
        onToggleComplete={() => {}}
        onTogglePin={() => {}}
        onUndoCreate={() => {}}
        onRequestDelete={() => {}}
      />,
    );
    const input = rerender
      ? (document.querySelector("header input") as HTMLInputElement)
      : null;
    expect(input).toBeTruthy();
    fireEvent.keyDown(input!, { key: "Enter" });
    expect(onSubmitRename).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input!, { key: "Escape" });
    expect(onCancelRename).toHaveBeenCalledTimes(1);
  });
});
