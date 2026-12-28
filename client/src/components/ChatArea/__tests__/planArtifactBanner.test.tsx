import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const updateSessionMeta = vi.fn();
vi.mock("../../../services/sessionService", () => ({
  sessionService: {
    updateSessionMeta: (...args: unknown[]) => updateSessionMeta(...args),
  },
}));
const toastError = vi.fn();
vi.mock("../../../stores/toastStore", () => ({
  toastError: (...args: unknown[]) => toastError(...args),
}));

import PlanArtifactBanner from "../PlanArtifactBanner";

const pending = {
  id: "plan_1",
  markdown: "# 登录改造计划\n\n1. 读取现有实现\n2. 修改并验证",
  title: "登录改造计划",
  revision: 1,
  status: "pending_review" as const,
  submittedAt: 1000,
};

describe("PlanArtifactBanner：计划产物展示与批准", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("无非法/缺失产物 ⇒ 不渲染", () => {
    const { container } = render(<PlanArtifactBanner />);
    expect(container.textContent ?? "").toBe("");
    const invalid = render(
      <PlanArtifactBanner planArtifact={{ ...pending, status: "bad" } as never} />,
    );
    expect(invalid.container.textContent ?? "").toBe("");
  });

  it("待审计划展示标题/修订，可展开查看 Markdown", () => {
    render(<PlanArtifactBanner sessionId="s1" planArtifact={pending} />);
    expect(screen.getByText(/计划待批准/)).toBeTruthy();
    expect(screen.getByText(/登录改造计划/)).toBeTruthy();
    expect(document.body.textContent).toContain("修订 1");

    expect(screen.queryByTestId("plan-artifact-markdown")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查看计划" }));
    expect(screen.getByTestId("plan-artifact-markdown").textContent).toContain(
      "1. 读取现有实现",
    );
    fireEvent.click(screen.getByRole("button", { name: "收起计划" }));
    expect(screen.queryByTestId("plan-artifact-markdown")).toBeNull();
  });

  it("点击批准 ⇒ 调用 updateSessionMeta(workMode=do) 并显示已批准", async () => {
    updateSessionMeta.mockResolvedValue(true);
    const onApproved = vi.fn();
    render(
      <PlanArtifactBanner
        sessionId="s1"
        planArtifact={pending}
        onApproved={onApproved}
      />,
    );
    fireEvent.click(screen.getByTestId("plan-artifact-approve"));
    await waitFor(() =>
      expect(updateSessionMeta).toHaveBeenCalledWith("s1", { workMode: "do" }),
    );
    await waitFor(() =>
      expect(document.body.textContent).toContain("计划已批准"),
    );
    expect(onApproved).toHaveBeenCalledWith("do");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("批准失败 ⇒ 提示错误且不切换为已批准", async () => {
    updateSessionMeta.mockResolvedValue(false);
    render(<PlanArtifactBanner sessionId="s1" planArtifact={pending} />);
    fireEvent.click(screen.getByTestId("plan-artifact-approve"));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(document.body.textContent).toContain("计划待批准");
  });

  it("已批准产物 ⇒ 展示已批准且无批准按钮", () => {
    render(
      <PlanArtifactBanner
        sessionId="s1"
        planArtifact={{ ...pending, status: "approved", approvedAt: 2000 }}
      />,
    );
    expect(document.body.textContent).toContain("计划已批准");
    expect(screen.queryByTestId("plan-artifact-approve")).toBeNull();
  });
});
