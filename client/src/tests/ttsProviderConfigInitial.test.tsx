/**
 * TTSProviderSection 已保存配置回显回归（Issue #1732）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { TTSProviderSection } from "../components/views/TTSProviderSection";
import { voiceService } from "../services/voiceService";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("TTSProviderSection 配置回显", () => {
  it("展开 Edge 配置表单时回显已保存的 voice/rate", async () => {
    vi.spyOn(voiceService, "getTTSProvidersDetail").mockResolvedValue([
      {
        name: "edge",
        supportedFormats: ["mp3"],
        config: { voice: "zh-CN-YunxiNeural", rate: "+10%" },
      },
    ] as never);
    vi.spyOn(voiceService, "getTTSHealth").mockResolvedValue({
      status: "ok",
      providers: ["edge"],
      providerDetails: [
        { name: "edge", supportedFormats: ["mp3"], available: true },
      ],
    } as never);

    const { container, unmount } = render(<TTSProviderSection />);
    await waitFor(() => {
      expect(container.textContent).toContain("edge");
    });
    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("edge"),
    )!;
    fireEvent.click(expandButton);

    const voiceInput = container.querySelector(
      'input[placeholder="zh-CN-XiaoxiaoNeural"]',
    ) as HTMLInputElement | null;
    const rateInput = container.querySelector(
      'input[placeholder="+0%"]',
    ) as HTMLInputElement | null;
    expect(voiceInput).not.toBeNull();
    expect(rateInput).not.toBeNull();
    expect(voiceInput!.value).toBe("zh-CN-YunxiNeural");
    expect(rateInput!.value).toBe("+10%");
    unmount();
  });
});
