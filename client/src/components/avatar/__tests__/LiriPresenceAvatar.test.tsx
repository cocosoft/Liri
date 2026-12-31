import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LiriPresenceAvatar } from "../LiriPresenceAvatar";
import {
  AVATAR_STATE_PRIORITY,
  type AvatarState,
} from "../../../avatar/avatarContract";

const STATE_MARKER: Partial<Record<AvatarState, string>> = {
  listening: '[data-ear-active="true"]',
  speaking: '[data-mouth-active="true"]',
  awaiting_approval: '[data-approval-badge="true"]',
  waiting_external: '[data-waiting-badge="true"]',
  tool_running: '[data-tool-badge="true"]',
  thinking: '[data-thinking-badge="true"]',
  paused: '[data-paused-badge="true"]',
  error: '[data-error-badge="true"]',
  offline: '[data-offline-badge="true"]',
};

function mockReducedMotion(matches: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("LiriPresenceAvatar", () => {
  it("每个状态都渲染 data-avatar-state 与对应语义标记", () => {
    mockReducedMotion(false);
    const { container, rerender } = render(<LiriPresenceAvatar state="idle" />);

    for (const state of AVATAR_STATE_PRIORITY) {
      rerender(<LiriPresenceAvatar state={state} />);
      const root = container.querySelector(`[data-avatar-state="${state}"]`);
      expect(root).not.toBeNull();
      expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      const marker = STATE_MARKER[state];
      if (marker) {
        expect(container.querySelector(marker)).not.toBeNull();
      }
      const status = screen.getByRole("status");
      expect(status.textContent ?? "").not.toContain("avatar.state.");
      expect(status.textContent?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("prefers-reduced-motion 时不启用动画，且样式表有降级兜底", () => {
    mockReducedMotion(true);
    const { container } = render(<LiriPresenceAvatar state="speaking" />);
    const root = container.querySelector('[data-avatar-state="speaking"]');
    expect(root?.getAttribute("data-reduced-motion")).toBe("true");
    expect(root?.getAttribute("data-animated")).toBe("false");

    const css = readFileSync(
      resolve(__dirname, "../avatarStyles.css"),
      "utf-8",
    );
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation: none");
  });

  it("折叠/关闭按钮是键盘可达的原生按钮并触发回调", () => {
    mockReducedMotion(false);
    const onClose = vi.fn();
    const onToggleCollapse = vi.fn();
    const { rerender } = render(
      <LiriPresenceAvatar
        state="idle"
        onClose={onClose}
        onToggleCollapse={onToggleCollapse}
      />,
    );

    const collapse = screen.getByRole("button", { name: "折叠虚拟形象" });
    const hide = screen.getByRole("button", { name: "隐藏虚拟形象" });
    expect(collapse.tagName).toBe("BUTTON");
    expect(hide.tagName).toBe("BUTTON");
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    const root = document.querySelector('[data-avatar-state="idle"]');
    expect(root?.id).toBeTruthy();
    expect(collapse.getAttribute("aria-controls")).toBe(root?.id);
    expect(collapse.className).toContain("h-6");
    expect(collapse.className).toContain("w-6");
    expect(hide.className).toContain("h-6");
    expect(hide.className).toContain("w-6");
    fireEvent.click(collapse);
    fireEvent.click(hide);
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <LiriPresenceAvatar
        state="idle"
        collapsed
        onClose={onClose}
        onToggleCollapse={onToggleCollapse}
      />,
    );
    const expand = screen.getByRole("button", { name: "展开虚拟形象" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(
      document
        .querySelector('[data-avatar-state="idle"]')
        ?.getAttribute("data-collapsed"),
    ).toBe("true");
  });

  it("视觉聚焦与振幅作为纯 props 映射到眼睛/嘴巴", () => {
    mockReducedMotion(false);
    const { container } = render(
      <LiriPresenceAvatar state="speaking" visionFocused amplitude={1.7} />,
    );
    expect(container.querySelector('[data-eye-focus="true"]')).not.toBeNull();
    const mouth = container.querySelector('[data-mouth-active="true"]');
    expect(mouth?.getAttribute("data-avatar-amplitude")).toBe("1");
  });

  it("错误态展示短错误码与重试入口，非错误态不展示", () => {
    mockReducedMotion(false);
    const onRetry = vi.fn();
    const { container, rerender } = render(
      <LiriPresenceAvatar
        state="error"
        errorCode="BACKEND_UNREACHABLE"
        onRetry={onRetry}
      />,
    );
    const code = container.querySelector(
      '[data-avatar-error-code="BACKEND_UNREACHABLE"]',
    );
    expect(code?.textContent).toBe("BACKEND_UNREACHABLE");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(
      <LiriPresenceAvatar
        state="idle"
        errorCode="BACKEND_UNREACHABLE"
        onRetry={onRetry}
      />,
    );
    expect(container.querySelector("[data-avatar-error-code]")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });
});
