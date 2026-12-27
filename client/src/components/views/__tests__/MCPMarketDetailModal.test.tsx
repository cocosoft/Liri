import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const tMock = vi.hoisted(() => (key: string) => key);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));

import { MCPMarketDetailModal } from "../MCPMarketDetailModal";
import type { ServerDetail } from "../../../services/mcpMarketplaceService";

function makeServer(repository: string): ServerDetail {
  return {
    name: "demo-server",
    title: "Demo Server",
    description: "demo",
    registry: "third_party",
    sourceRegistry: "github",
    author: "tester",
    categories: [],
    isOfficial: false,
    installTypes: ["npm"],
    rating: 4,
    installCount: 3,
    lastUpdated: "2026-01-01",
    protocolVersion: "2025-11-25",
    readme: "# demo",
    tools: [],
    requiredEnv: [],
    exampleConfig: {},
    license: "MIT",
    repository,
    knownIssues: [],
  };
}

function renderModal(
  server: ServerDetail,
  overrides: Partial<Parameters<typeof MCPMarketDetailModal>[0]> = {},
) {
  const props = {
    server,
    isInstalled: false,
    isEnabled: false,
    installing: false,
    onClose: vi.fn(),
    onInstall: vi.fn(),
    onUninstall: vi.fn(),
    onToggle: vi.fn(),
    ...overrides,
  };
  render(<MCPMarketDetailModal {...props} />);
  return props;
}

describe("MCPMarketDetailModal 仓库安全链接（Issue #292）", () => {
  it("安全 repository 渲染外链，安装按钮与 Escape 正常", () => {
    const props = renderModal(makeServer("https://github.com/example/mcp"));
    const link = screen.getByRole("link", {
      name: "https://github.com/example/mcp",
    });
    expect(link.getAttribute("href")).toBe("https://github.com/example/mcp");
    fireEvent.click(screen.getByText("mcp.install"));
    expect(props.onInstall).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("javascript: repository 不渲染为链接", () => {
    renderModal(makeServer("javascript:alert(1)"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("rating 超出范围时安全 clamp 并渲染五颗实心星", () => {
    renderModal({
      ...makeServer("https://github.com/example/mcp"),
      rating: 9,
    });
    expect(screen.getByText(/★★★★★/)).toBeTruthy();
  });

  it("操作中禁用已安装服务器的启停与卸载按钮", () => {
    renderModal(makeServer("https://github.com/example/mcp"), {
      isInstalled: true,
      isEnabled: true,
      installing: true,
    });
    const toggle = screen
      .getByText("common.disable")
      .closest("button") as HTMLButtonElement | null;
    const uninstall = screen
      .getByText("common.uninstall")
      .closest("button") as HTMLButtonElement | null;
    expect(toggle?.disabled).toBe(true);
    expect(uninstall?.disabled).toBe(true);
  });
});
