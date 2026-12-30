/**
 * W5：已安装扩展页面容器（app info manifest → iframe sandbox / 未启用错误）。
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import ExtensionPage from "../ExtensionPage";

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/extensions/:extensionId" element={<ExtensionPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ExtensionPage（W5）", () => {
  it("已启用 iframe 扩展重写宿主 UI 路径并施加 sandbox allow-scripts", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          extensions: [
            {
              id: "openliri.wb-tts",
              name: "语音合成",
              moduleId: "ext.openliri.wb-tts",
              enabled: true,
              state: "enabled",
              capabilities: ["workbench.ui", "tools"],
              permissions: ["network"],
              workbench: {
                group: "modules",
                nav: { label: { default: "语音合成" } },
                ui: {
                  mode: "iframe",
                  entry: "/ui/index.html",
                  apiVersion: 1,
                },
              },
            },
          ],
        }),
      }),
    );
    renderAt("/extensions/openliri.wb-tts");
    const iframe = await screen.findByTitle("openliri.wb-tts");
    expect(iframe.getAttribute("src")).toBe(
      "/v1/extensions/official/openliri.wb-tts/ui/index.html",
    );
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(screen.getByTestId("extension-page-permissions")).toHaveTextContent(
      "能力：workbench.ui、tools",
    );
    expect(screen.getByTestId("extension-page-permissions")).toHaveTextContent(
      "权限：network",
    );
  });

  it("携带 artifactId/path 查询参数时展示待打开产物上下文", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          extensions: [
            {
              id: "openliri.wb-image",
              name: "图像工坊",
              moduleId: "ext.openliri.wb-image",
              enabled: true,
              state: "enabled",
              capabilities: ["workbench.ui", "tools"],
              permissions: ["network"],
              workbench: {
                group: "modules",
                nav: { label: { default: "图像工坊" } },
                ui: {
                  mode: "iframe",
                  entry: "/ui/index.html",
                  apiVersion: 1,
                },
              },
            },
          ],
        }),
      }),
    );
    renderAt(
      "/extensions/openliri.wb-image?artifactId=art-1&path=%2Ftmp%2Fout.png",
    );
    expect(
      await screen.findByTestId("extension-artifact-context"),
    ).toHaveTextContent("art-1");
    expect(screen.getByTestId("extension-artifact-context")).toHaveTextContent(
      "/tmp/out.png",
    );
  });

  it("收到扩展列表更新且当前扩展被卸载时移除 iframe 并展示错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          extensions: [
            {
              id: "openliri.wb-tts",
              name: "语音合成",
              moduleId: "ext.openliri.wb-tts",
              enabled: true,
              state: "enabled",
              capabilities: ["workbench.ui", "tools"],
              permissions: ["network"],
              workbench: {
                group: "modules",
                nav: { label: { default: "语音合成" } },
                ui: {
                  mode: "iframe",
                  entry: "/ui/index.html",
                  apiVersion: 1,
                },
              },
            },
          ],
        }),
      }),
    );
    renderAt("/extensions/openliri.wb-tts");
    expect(await screen.findByTitle("openliri.wb-tts")).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("liri:extensions-updated", {
          detail: { extensions: [] },
        }),
      );
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("扩展未安装");
    await waitFor(() => expect(document.querySelector("iframe")).toBeNull());
  });

  it("未安装或未启用扩展展示错误，不渲染 iframe", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          extensions: [
            {
              id: "openliri.wb-tts",
              moduleId: "ext.openliri.wb-tts",
              enabled: false,
              state: "installed",
              workbench: {
                group: "modules",
                nav: { label: { default: "语音合成" } },
                ui: {
                  mode: "iframe",
                  entry: "/ui/index.html",
                  apiVersion: 1,
                },
              },
            },
          ],
        }),
      }),
    );
    renderAt("/extensions/openliri.wb-tts");
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("扩展未启用"),
    );
    expect(document.querySelector("iframe")).toBeNull();
  });
});
