import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import SessionDetailModal from "../components/ChatArea/SessionDetailModal";

vi.mock("../components/ChatArea/SessionOrganizationPanel", () => ({
  default: () => <div data-testid="org-panel" />,
}));

describe("SessionDetailModal 布局", () => {
  it("详情面板具备响应式宽度与高度滚动，避免长内容溢出", () => {
    render(
      <SessionDetailModal
        session={{
          id: "s1",
          title: "测试会话",
          messageCount: 2,
          roundCount: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }}
        onClose={vi.fn()}
      />,
    );
    const panel = screen.getByTestId("session-detail-panel");
    expect(panel.className).toContain("w-[480px]");
    expect(panel.className).toContain("max-w-[92vw]");
    expect(panel.className).toContain("max-h-[85vh]");
    expect(panel.className).toContain("overflow-y-auto");
    expect(screen.getByTestId("org-panel")).toBeTruthy();
  });
});
