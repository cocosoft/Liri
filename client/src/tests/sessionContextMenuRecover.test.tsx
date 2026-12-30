import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import SessionContextMenu from "../components/ChatArea/SessionContextMenu";

describe("SessionContextMenu 异常会话恢复", () => {
  it("异常会话显示恢复动作并回调 sessionId", () => {
    const onRecoverStale = vi.fn();
    render(
      <SessionContextMenu
        x={10}
        y={10}
        sessionId="s1"
        isPinned={false}
        isAbnormal
        onRename={vi.fn()}
        onCopyId={vi.fn()}
        onExport={vi.fn()}
        onTogglePin={vi.fn()}
        onRecoverStale={onRecoverStale}
      />,
    );
    fireEvent.click(screen.getByTestId("recover-stale-session"));
    expect(onRecoverStale).toHaveBeenCalledWith("s1");
  });

  it("普通会话不显示恢复动作", () => {
    render(
      <SessionContextMenu
        x={10}
        y={10}
        sessionId="s1"
        isPinned={false}
        onRename={vi.fn()}
        onCopyId={vi.fn()}
        onExport={vi.fn()}
        onTogglePin={vi.fn()}
        onRecoverStale={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("recover-stale-session")).toBeNull();
  });

  it("具备菜单 ARIA 语义且 Escape 触发关闭（issue #2456）", () => {
    const onClose = vi.fn();
    render(
      <SessionContextMenu
        x={10}
        y={10}
        sessionId="s1"
        isPinned={false}
        onRename={vi.fn()}
        onCopyId={vi.fn()}
        onExport={vi.fn()}
        onTogglePin={vi.fn()}
        onClose={onClose}
      />,
    );
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
