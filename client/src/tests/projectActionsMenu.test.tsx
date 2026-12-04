// P2-2（2026-12-04）回归锁：项目操作菜单的焦点管理。
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Workspace } from "@/stores/root-store/types";
import { ProjectActionsMenu } from "@/components/projects/ProjectActionsMenu";

const project = {
  id: "p1",
  name: "测试项目",
  path: "",
  status: "active",
  createdAt: 0,
  updatedAt: 0,
} as unknown as Workspace;

function Harness() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);
  const noop = vi.fn();
  return (
    <div>
      <button ref={triggerRef} onClick={() => setOpen(true)}>
        trigger
      </button>
      {open && (
        <ProjectActionsMenu
          project={project}
          onClose={() => setOpen(false)}
          triggerRef={triggerRef}
          onRename={noop}
          onRelocate={noop}
          onToggleAutonomy={noop}
          onToggleComplete={noop}
          onTogglePin={noop}
          onUndoCreate={noop}
          onDelete={noop}
        />
      )}
    </div>
  );
}

describe("ProjectActionsMenu 焦点管理", () => {
  it("打开后焦点进入第一项，方向键在菜单项间循环", () => {
    render(<Harness />);
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(6);
    expect(items[0]).toHaveFocus();

    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();

    fireEvent.keyDown(items[1], { key: "ArrowUp" });
    expect(items[0]).toHaveFocus();
  });

  it("选择动作关闭菜单后，焦点归还触发按钮", async () => {
    render(<Harness />);
    fireEvent.click(screen.getAllByRole("menuitem")[0]);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "trigger" })).toHaveFocus();
    });
  });
});
