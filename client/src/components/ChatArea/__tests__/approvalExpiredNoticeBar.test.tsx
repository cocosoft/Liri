/**
 * ApprovalExpiredNoticeBar（2026-12-21）：上次审批过期提示与定位入口。
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import i18n from "../../../i18n";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(i18n.t(key, opts as never)),
    i18n: { changeLanguage: () => Promise.resolve(), language: "zh" },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import ApprovalExpiredNoticeBar from "../ApprovalExpiredNoticeBar";

describe("ApprovalExpiredNoticeBar", () => {
  it("无过期标记 ⇒ 不渲染", () => {
    const { container } = render(<ApprovalExpiredNoticeBar expiredAt={0} />);
    expect(container.textContent).toBe("");
  });

  it("有过期标记 ⇒ 展示提示；有目标消息时提供定位按钮并回调", () => {
    const onLocate = vi.fn();
    render(
      <ApprovalExpiredNoticeBar
        expiredAt={1_700_000_000_000}
        messageId="msg-1"
        onLocate={onLocate}
      />,
    );
    expect(screen.getByText(/上一次审批已过期且未执行/)).toBeDefined();
    fireEvent.click(screen.getByTestId("approval-expired-locate"));
    expect(onLocate).toHaveBeenCalledTimes(1);
  });

  it("找不到对应消息（messageId 为空）⇒ 只提示，不给定位按钮", () => {
    render(
      <ApprovalExpiredNoticeBar expiredAt={1_700_000_000_000} messageId={null} />,
    );
    expect(screen.getByText(/上一次审批已过期且未执行/)).toBeDefined();
    expect(screen.queryByTestId("approval-expired-locate")).toBeNull();
  });
});
