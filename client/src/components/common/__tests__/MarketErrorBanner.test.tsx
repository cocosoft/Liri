import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import MarketErrorBanner from "../MarketErrorBanner";

describe("MarketErrorBanner（Issue #278）", () => {
  it("渲染错误文案并支持点击关闭", () => {
    const onDismiss = vi.fn();
    render(
      <MarketErrorBanner
        message="boom"
        onDismiss={onDismiss}
        dismissLabel="Close"
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("boom");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
