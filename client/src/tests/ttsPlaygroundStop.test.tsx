/**
 * TTSPlayground 停止按钮与后端 /v1/tts/stop 联动回归（Issue #1730）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import TTSPlayground from "../components/views/TTSPlayground";
import { http as apiHttp } from "../services/httpClient";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem("liri-tts-history");
  document.body.innerHTML = "";
});

function findButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button"));
}

describe("TTSPlayground 停止联动", () => {
  it("合成完成后停止按钮可用，点击调用后端 /v1/tts/stop 并暂停音频", async () => {
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => {});
    const postSpy = vi
      .spyOn(apiHttp, "post")
      .mockImplementation(async (url: string) => {
        if (url === "/v1/voice/tts") {
          return {
            ok: true,
            data: { audioUrl: "data:audio/mp3;base64,AA" },
          } as never;
        }
        return { ok: true, data: { success: true } } as never;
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

    const synthButton = findButtons(container)[0]!;
    fireEvent.click(synthButton);
    await waitFor(() => {
      expect(container.querySelector("audio")).not.toBeNull();
    });

    const stopButton = findButtons(container)[1]!;
    expect(stopButton.disabled).toBe(false);
    fireEvent.click(stopButton);

    await waitFor(() => {
      expect(postSpy.mock.calls.some(([url]) => url === "/v1/tts/stop")).toBe(
        true,
      );
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(loadSpy).toHaveBeenCalled();
  });

  it("合成进行中点击停止也通知后端 /v1/tts/stop", async () => {
    const pending: { resolveSynth?: (value: unknown) => void } = {};
    const postSpy = vi
      .spyOn(apiHttp, "post")
      .mockImplementation((url: string) => {
        if (url === "/v1/voice/tts") {
          return new Promise((resolve) => {
            pending.resolveSynth = resolve;
          }) as never;
        }
        return Promise.resolve({ ok: true, data: { success: true } } as never);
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

    fireEvent.click(findButtons(container)[0]!);
    await waitFor(() => {
      expect(postSpy.mock.calls.some(([url]) => url === "/v1/voice/tts")).toBe(
        true,
      );
    });
    fireEvent.click(findButtons(container)[1]!);

    await waitFor(() => {
      expect(postSpy.mock.calls.some(([url]) => url === "/v1/tts/stop")).toBe(
        true,
      );
    });
    pending.resolveSynth?.(null);
  });
});
