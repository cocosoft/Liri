/**
 * ProjectActionsMenu 焦点归还回归（2026-12-16 浏览器实测缺陷）
 *
 * 缺陷：点「重命名」时菜单卸载清理无条件 `trigger.focus()`，抢走同帧挂载的
 * 内联输入框（autoFocus）焦点 ⇒ 立即 blur ⇒ 以未改动原名误提交。
 *
 * 锁定：
 *  ① 菜单项动作同时挂载新聚焦元素 ⇒ 焦点留在该元素，不归还触发按钮；
 *  ② 普通关闭（无新焦点接管）⇒ 焦点归还触发按钮。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";

import { ProjectActionsMenu } from "../ProjectActionsMenu";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const project = {
  id: "proj_1",
  name: "P1",
  status: "active",
  pinned: false,
  createdAt: new Date().toISOString(),
} as never;

function Harness({
  action,
}: {
  /** rename=菜单项会挂载 autoFocus 编辑框；close=仅关闭菜单 */
  action: "rename" | "close";
}) {
  const [showMenu, setShowMenu] = useState(true);
  const [editing, setEditing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button ref={triggerRef} type="button">
        trigger
      </button>
      {editing ? (
        <input data-testid="rename-input" autoFocus defaultValue="原名" />
      ) : (
        <span>name</span>
      )}
      {showMenu && (
        <ProjectActionsMenu
          project={project}
          triggerRef={triggerRef}
          onClose={() => setShowMenu(false)}
          onRename={() => {
            if (action === "rename") setEditing(true);
          }}
          onRelocate={vi.fn()}
          onToggleAutonomy={vi.fn()}
          onToggleComplete={vi.fn()}
          onTogglePin={vi.fn()}
          onUndoCreate={vi.fn()}
          onDelete={vi.fn()}
        />
      )}
    </div>
  );
}

beforeEach(() => {
  document.body.focus();
});

describe("ProjectActionsMenu 焦点归还", () => {
  it("「重命名」挂载编辑框时不抢焦点：焦点留在输入框，不触发误 blur", async () => {
    render(<Harness action="rename" />);
    fireEvent.click(screen.getByText("projects.rename"));

    const input = screen.getByTestId("rename-input");
    expect(document.activeElement).toBe(input);

    // 缺陷路径：清理函数 setTimeout(0) 归还触发按钮 ⇒ 输入框被 blur
    await waitFor(() => expect(document.activeElement).toBe(input));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.activeElement).toBe(input);
  });

  it("普通关闭菜单 ⇒ 焦点归还触发按钮", async () => {
    render(<Harness action="close" />);
    fireEvent.click(screen.getByText("projects.pin"));

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByText("trigger")),
    );
  });
});
