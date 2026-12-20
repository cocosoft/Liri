/**
 * #30（2026-10-30 遗留收口）：异常会话在 ChatArea 顶部展示状态条
 * （错误/中断 + 原因摘要 + 时间 + 重试/继续入口）。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import SessionStatusBar from "../components/ChatArea/SessionStatusBar";
import { resolveAbnormalSessionStatusBar } from "../utils/sessionStatus";

describe("resolveAbnormalSessionStatusBar", () => {
  it("error + failed_stale ⇒ 危险态 + 崩溃恢复原因", () => {
    expect(
      resolveAbnormalSessionStatusBar({
        status: "error",
        crashRecovery: "failed_stale",
      }),
    ).toEqual({
      tone: "danger",
      titleKey: "chat.sessionStatusError",
      summaryKey: "chat.sessionStatusErrorCrashReason",
    });
  });

  it("paused 无原因标记 ⇒ 警告态 + 通用说明", () => {
    expect(resolveAbnormalSessionStatusBar({ status: "paused" })).toEqual({
      tone: "warning",
      titleKey: "chat.sessionStatusPaused",
      summaryKey: "chat.sessionStatusPausedHint",
    });
  });

  it("正常态 / 待审批 ⇒ 不展示状态条", () => {
    expect(resolveAbnormalSessionStatusBar({ status: "active" })).toBeNull();
    expect(
      resolveAbnormalSessionStatusBar({ status: "requires_action" }),
    ).toBeNull();
  });
});

describe("SessionStatusBar 组件", () => {
  it("展示中文状态、原因摘要、时间与重试/继续按钮", () => {
    const onRetry = vi.fn();
    const onContinue = vi.fn();
    const updatedAt = new Date().toISOString();
    render(
      <SessionStatusBar
        info={{
          tone: "danger",
          titleKey: "chat.sessionStatusError",
          summaryKey: "chat.sessionStatusErrorHint",
        }}
        updatedAt={updatedAt}
        onRetry={onRetry}
        onContinue={onContinue}
      />,
    );

    const bar = screen.getByTestId("session-status-bar");
    expect(bar.textContent).toContain("出错");
    expect(bar.textContent).toContain(
      "该会话上一轮执行出错，未正常完成；可打开查看已有消息后重试。",
    );
    expect(bar.textContent).toMatch(/\d{1,2}:\d{2}/);

    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    fireEvent.click(screen.getByRole("button", { name: /继续生成/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});
