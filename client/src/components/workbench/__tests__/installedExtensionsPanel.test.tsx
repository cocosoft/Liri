/**
 * W5：已安装扩展面板启停/卸载回调语义。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import InstalledExtensionsPanel, {
  type InstalledExtensionItem,
} from "../InstalledExtensionsPanel";

const extensions: InstalledExtensionItem[] = [
  {
    id: "openliri.wb-tts",
    name: "语音合成",
    version: "1.0.0",
    source: "builtin",
    enabled: true,
    capabilities: ["workbench.ui", "tools", "mcp.client"],
    permissions: [],
  },
  {
    id: "openliri.wb-image",
    name: "图像工坊",
    version: "1.0.0",
    source: "builtin",
    enabled: false,
    capabilities: ["workbench.ui"],
    permissions: [],
  },
];

describe("InstalledExtensionsPanel（W5）", () => {
  it("按 enabled 状态分发 disable/enable 回调，并支持卸载", () => {
    const onEnable = vi.fn();
    const onDisable = vi.fn();
    const onOpen = vi.fn();
    const onRollback = vi.fn();
    const onUninstall = vi.fn();
    render(
      <InstalledExtensionsPanel
        extensions={extensions}
        onEnable={onEnable}
        onDisable={onDisable}
        onOpen={onOpen}
        onRollback={onRollback}
        onUninstall={onUninstall}
      />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "打开" })[0]!);
    expect(onOpen).toHaveBeenCalledWith("openliri.wb-tts");
    fireEvent.click(screen.getAllByRole("button", { name: "回滚" })[0]!);
    expect(onRollback).toHaveBeenCalledWith("openliri.wb-tts");
    fireEvent.click(screen.getByRole("button", { name: "禁用" }));
    expect(onDisable).toHaveBeenCalledWith("openliri.wb-tts");
    fireEvent.click(screen.getByRole("button", { name: "启用" }));
    expect(onEnable).toHaveBeenCalledWith("openliri.wb-image");
    const uninstallButtons = screen.getAllByRole("button", { name: "卸载" });
    fireEvent.click(uninstallButtons[0]!);
    expect(onUninstall).toHaveBeenCalledWith("openliri.wb-tts", {
      purgeData: false,
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(uninstallButtons[1]!);
    expect(onUninstall).toHaveBeenLastCalledWith("openliri.wb-image", {
      purgeData: true,
    });
  });
});
