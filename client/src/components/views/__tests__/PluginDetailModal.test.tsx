import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { PluginDetailModal } from "../PluginDetailModal";
import type {
  MarketplacePlugin,
  MarketplacePluginVersion,
} from "../../../services/pluginMarketplaceService";

const plugin: MarketplacePlugin = {
  id: "p",
  name: "Plugin P",
  description: "demo",
  version: "2.0.0",
  author: "tester",
  tags: ["official"],
  downloads: 1,
  rating: 4,
  updatedAt: "2026-01-01",
  repository: "https://github.com/example/plugin",
  homepage: "https://example.com/plugin",
};

const versions: MarketplacePluginVersion[] = [
  { version: "2.0.0", publishedAt: "2026-02-01T00:00:00Z" },
];

function renderModal(
  overrides: Partial<Parameters<typeof PluginDetailModal>[0]> = {},
) {
  const props = {
    plugin,
    versions,
    isDark: false,
    isInstalled: false,
    installing: false,
    onClose: vi.fn(),
    onInstall: vi.fn(),
    onUninstall: vi.fn(),
    ...overrides,
  };
  const { container } = render(<PluginDetailModal {...props} />);
  return { ...props, container };
}

describe("PluginDetailModal（Issue #280）", () => {
  it("展示版本、安全链接，未安装时点击安装触发回调", () => {
    const props = renderModal();
    expect(screen.getByText("v2.0.0")).toBeTruthy();
    const repo = screen.getByRole("link", {
      name: "https://github.com/example/plugin",
    });
    expect(repo.getAttribute("href")).toBe("https://github.com/example/plugin");
    expect(
      screen
        .getByRole("link", { name: "https://example.com/plugin" })
        .getAttribute("href"),
    ).toBe("https://example.com/plugin");
    expect(screen.getByText("pluginMarket.versionsLabel")).toBeTruthy();

    fireEvent.click(screen.getByText("pluginMarket.install"));
    expect(props.onInstall).toHaveBeenCalledTimes(1);
  });

  it("已安装时点击卸载触发回调，Escape 关闭", () => {
    const props = renderModal({ isInstalled: true });
    fireEvent.click(screen.getByText("pluginMarket.uninstall"));
    expect(props.onUninstall).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("操作中禁用已安装卸载按钮", () => {
    renderModal({ isInstalled: true, installing: true });
    const button = screen
      .getByText("pluginMarket.uninstall")
      .closest("button") as HTMLButtonElement | null;
    expect(button?.disabled).toBe(true);
  });

  it("操作中忽略 Escape/遮罩并禁用关闭按钮", () => {
    const props = renderModal({ installing: true });
    const closeButton = screen
      .getByText("✕")
      .closest("button") as HTMLButtonElement | null;
    expect(closeButton?.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    const overlay = props.container.firstElementChild as HTMLElement | null;
    expect(overlay).toBeTruthy();
    fireEvent.click(overlay!);
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("非 http(s) 仓库地址不渲染为链接", () => {
    renderModal({
      plugin: {
        ...plugin,
        repository: "javascript:alert(1)",
        homepage: undefined,
      },
    });
    expect(screen.queryByRole("link")).toBeNull();
  });
});
