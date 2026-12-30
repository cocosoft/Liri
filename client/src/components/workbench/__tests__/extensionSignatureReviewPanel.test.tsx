/**
 * W6：官方扩展签名审核摘要面板。
 */
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import ExtensionSignatureReviewPanel from "../ExtensionSignatureReviewPanel";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ExtensionSignatureReviewPanel（W6）", () => {
  it("展示目录包的发布者、签名声明与安装状态", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          catalog: [
            {
              id: "openliri.wb-tts",
              label: "语音合成",
              installed: false,
              publisher: "openliri",
              signature: "present",
              sizeBytes: 4096,
            },
            {
              id: "openliri.wb-office",
              label: "办公套件",
              installed: true,
              state: "enabled",
              signature: "missing",
            },
          ],
        }),
      }),
    );
    render(<ExtensionSignatureReviewPanel />);
    const panel = await screen.findByTestId("extension-signature-review-panel");
    expect(panel).toHaveTextContent("官方 · 发布者：openliri");
    expect(panel).toHaveTextContent("已声明签名");
    expect(panel).toHaveTextContent("4096 bytes");
    expect(panel).toHaveTextContent("缺少签名");
    expect(panel).toHaveTextContent("已安装（enabled）");
    await waitFor(() =>
      expect(screen.getByText("语音合成")).toBeInTheDocument(),
    );
  });

  it("无目录数据时不渲染", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue({ ok: true, json: async () => ({ catalog: [] }) }),
    );
    const { container } = render(<ExtensionSignatureReviewPanel />);
    await waitFor(() =>
      expect(
        container.querySelector(
          '[data-testid="extension-signature-review-panel"]',
        ),
      ).toBeNull(),
    );
  });
});
