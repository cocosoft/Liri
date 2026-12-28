/**
 * TTSPlayground 保存扩展名使用后端实际格式回归（Issue #1739）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import TTSPlayground from "../components/views/TTSPlayground";
import { http as apiHttp } from "../services/httpClient";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem("liri-tts-history");
  document.body.innerHTML = "";
});

describe("TTSPlayground 保存实际音频格式", () => {
  it("使用后端返回 audioFormat 作为下载扩展名", async () => {
    vi.spyOn(apiHttp, "post").mockResolvedValue({
      ok: true,
      data: {
        audioUrl: "data:audio/wav;base64,AA",
        audioFormat: "wav",
      },
    } as never);
    let downloadedName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloadedName = this.download;
    });

    const { container } = render(
      <TTSPlayground
        activeVoice="zh-CN-XiaoxiaoNeural"
        activeFormat="mp3"
        speed={1}
        provider="edge"
      />,
    );
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "你好" } });

    const buttons = () =>
      Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
    fireEvent.click(buttons()[0]!);
    await waitFor(() => {
      expect(container.querySelector("audio")).not.toBeNull();
    });

    fireEvent.click(buttons()[2]!);
    expect(downloadedName).toMatch(/\.wav$/);
  });
});
