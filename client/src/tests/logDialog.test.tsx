import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { LogDialog } from "../components/common/LogDialog";

describe("LogDialog 共享日志弹窗", () => {
  it("具备 dialog 语义、Esc 与遮罩关闭", () => {
    const onClose = vi.fn();
    render(
      <LogDialog open onClose={onClose} title="日志详情" isDark={false}>
        <div>body-content</div>
      </LogDialog>,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("body-content")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Portal 到 body、锁定背景滚动、焦点陷阱并在关闭后恢复焦点", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open";
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const { container, unmount } = render(
      <LogDialog
        open
        onClose={onClose}
        title="无障碍弹窗"
        titleText="无障碍弹窗"
      >
        <button type="button">inside-1</button>
        <button type="button">inside-2</button>
      </LogDialog>,
    );

    const dialog = screen.getByRole("dialog");
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.style.overflow).toBe("hidden");

    const closeButton = screen.getByRole("button", { name: "关闭" });
    const inside1 = screen.getByRole("button", { name: "inside-1" });
    const inside2 = screen.getByRole("button", { name: "inside-2" });

    await waitFor(() => expect(closeButton).toHaveFocus());

    inside2.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(closeButton).toHaveFocus();

    closeButton.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(inside2).toHaveFocus();

    // 非边界位置不拦截默认 Tab 行为（由浏览器移动到下一个可聚焦元素）
    inside1.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(inside1).toHaveFocus();

    unmount();
    expect(document.body.style.overflow).not.toBe("hidden");
    expect(trigger).toHaveFocus();
    trigger.remove();
  });
});
