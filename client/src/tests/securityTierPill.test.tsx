/**
 * #46：SecurityTierPill 组件交互测试（三档切换 / 许愿式 / 高级 / 全开二次确认）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("../components/ChatArea/PermissionModeMenu", () => ({
  default: ({ inline }: { inline?: boolean }) => (
    <div data-testid="permission-mode-menu">{inline ? "inline" : "popup"}</div>
  ),
}));

import SecurityTierPill from "../components/ChatArea/SecurityTierPill";
import { sessionService } from "../services/sessionService";
import type { SecurityTierPreset } from "../types";

const PRESET_WORKSPACE: SecurityTierPreset = {
  tier: "workspace",
  approvalMode: "auto-local",
  permissionMode: "default",
  sandboxEnabled: true,
  permissionLevel: "standard",
};
const PRESET_ASK: SecurityTierPreset = {
  tier: "ask",
  approvalMode: "ask",
  permissionMode: "plan",
  sandboxEnabled: true,
  permissionLevel: "standard",
};

beforeEach(() => {
  vi.spyOn(sessionService, "updateSessionSecurityTier").mockResolvedValue(
    PRESET_WORKSPACE,
  );
  vi.spyOn(sessionService, "updateSessionMeta").mockResolvedValue(true);
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderPill(overrides: Record<string, unknown> = {}) {
  const onChanged = vi.fn();
  const onMetaChanged = vi.fn();
  render(
    <SecurityTierPill
      sessionId="s-1"
      approvalMode="auto-local"
      permissionMode="default"
      autonomy="interactive"
      sessionType="local"
      onChanged={onChanged}
      onMetaChanged={onMetaChanged}
      {...overrides}
    />,
  );
  return { onChanged, onMetaChanged };
}

function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: /安全档位/ }));
}

describe("SecurityTierPill 三档切换", () => {
  it("展示当前档位；点选「需确认」调用 updateSessionSecurityTier 并回传 preset", async () => {
    const spy = vi
      .spyOn(sessionService, "updateSessionSecurityTier")
      .mockResolvedValue(PRESET_ASK);
    const { onChanged } = renderPill();
    expect(screen.getByRole("button", { name: /仅工作区/ })).toBeTruthy();

    openMenu();
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /需确认/ }));

    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("s-1", "ask", undefined);
    });
    expect(onChanged).toHaveBeenCalledWith(PRESET_ASK);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("许愿式模式下切档同一请求收回 autonomy=interactive", async () => {
    const spy = vi.spyOn(sessionService, "updateSessionSecurityTier");
    renderPill({ autonomy: "demand" });
    expect(screen.getByRole("button", { name: /许愿式/ })).toBeTruthy();

    openMenu();
    fireEvent.click(screen.getByRole("option", { name: /仅工作区/ }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("s-1", "workspace", {
        autonomy: "interactive",
      });
    });
  });
});

describe("SecurityTierPill 全开二次确认", () => {
  it("点「全开」先显示确认区，不立即切换；确认后才调用接口", async () => {
    const spy = vi.spyOn(sessionService, "updateSessionSecurityTier");
    renderPill();
    openMenu();

    fireEvent.click(screen.getByRole("option", { name: /全开/ }));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.getByText(/确认切换？/)).toBeTruthy();

    // 取消后不调用
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.queryByText(/确认切换？/)).toBeNull();

    // 重开并确认
    fireEvent.click(screen.getByRole("option", { name: /全开/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认切换" }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("s-1", "full", undefined);
    });
  });
});

describe("SecurityTierPill 许愿式与高级", () => {
  it("切换许愿式调用 updateSessionMeta 并回调 onMetaChanged", async () => {
    const spy = vi.spyOn(sessionService, "updateSessionMeta");
    const { onMetaChanged } = renderPill();
    openMenu();

    fireEvent.click(screen.getByRole("option", { name: /许愿式/ }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("s-1", {
        autonomy: "demand",
        permissionMode: "auto",
      });
    });
    expect(onMetaChanged).toHaveBeenCalledWith({
      autonomy: "demand",
      permissionMode: "auto",
    });
  });

  it("展开「高级」后渲染 PermissionModeMenu（inline）", () => {
    renderPill();
    openMenu();
    expect(screen.queryByTestId("permission-mode-menu")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: /高级：直接指定权限模式/ }),
    );
    const menu = screen.getByTestId("permission-mode-menu");
    expect(menu.textContent).toBe("inline");
  });
});
