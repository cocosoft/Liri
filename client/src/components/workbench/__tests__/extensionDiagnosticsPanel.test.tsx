/**
 * W6：扩展诊断摘要面板（脱敏状态/授权/MCP/审计计数）。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ExtensionDiagnosticsPanel from "../ExtensionDiagnosticsPanel";

describe("ExtensionDiagnosticsPanel（W6）", () => {
  it("无诊断或无扩展时不渲染", () => {
    const { container, rerender } = render(
      <ExtensionDiagnosticsPanel diagnostics={null} />,
    );
    expect(container.firstChild).toBeNull();
    rerender(
      <ExtensionDiagnosticsPanel
        diagnostics={{
          extensionCount: 0,
          loaded: [],
          auditEvents: 0,
          extensions: [],
        }}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("展示扩展数量、已加载列表、审计计数与各扩展状态/授权/MCP", async () => {
    render(
      <ExtensionDiagnosticsPanel
        diagnostics={{
          extensionCount: 1,
          loaded: ["openliri.wb-tts"],
          auditEvents: 4,
          marketplaceAudit: [
            {
              action: "install",
              extensionId: "openliri.wb-tts",
              at: 1,
            },
          ],
          extensions: [
            {
              id: "openliri.wb-tts",
              version: "1.0.0",
              state: "loaded",
              grants: ["tools", "workbench.ui"],
              capabilities: ["tools", "workbench.ui"],
              permissions: [],
              mcpServers: [],
            },
          ],
        }}
      />,
    );
    expect(
      screen.getByTestId("extension-diagnostics-panel"),
    ).toBeInTheDocument();
    expect(screen.getByText(/扩展 1 个/)).toBeInTheDocument();
    expect(screen.getByText(/审计事件 4 条/)).toBeInTheDocument();
    expect(screen.getByText(/市场审计 1 条/)).toBeInTheDocument();
    expect(
      screen.getByText(/最近市场操作：install:openliri\.wb-tts/),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/openliri\.wb-tts/).length).toBeGreaterThan(0);
    expect(screen.getByText(/loaded/)).toBeInTheDocument();
    expect(screen.getByText(/授权：tools、workbench\.ui/)).toBeInTheDocument();

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectURL = vi.fn(() => "blob:diag");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "复制诊断 JSON" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已复制诊断 JSON",
    );
    expect(writeText).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "下载诊断 JSON" }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:diag");
  });
});
