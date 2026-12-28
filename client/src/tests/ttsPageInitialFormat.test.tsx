/**
 * TTSPage 初始格式按默认选中 Provider 选择回归（Issue #1742）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { http as apiHttp } from "../services/httpClient";

vi.mock("../components/views/TTSProviderSection", () => ({
  TTSProviderSection: () => null,
}));
vi.mock("../components/views/TTSPersonaManager", () => ({
  TTSPersonaManager: () => null,
}));
vi.mock("../components/views/VoiceSelector", () => ({
  VoiceSelector: ({
    provider,
    activeFormat,
  }: {
    provider: string;
    activeFormat?: string;
  }) => <div data-testid="voice-selector">{`${provider}|${activeFormat}`}</div>,
}));
vi.mock("../components/views/TTSPlayground", () => ({
  default: ({
    provider,
    activeFormat,
  }: {
    provider: string;
    activeFormat?: string;
  }) => <div data-testid="tts-playground">{`${provider}|${activeFormat}`}</div>,
}));

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("TTSPage 初始格式", () => {
  it("edge 非第一个 Provider 时 activeFormat 取 edge 的首个格式", async () => {
    vi.spyOn(apiHttp, "get").mockResolvedValue({
      ok: true,
      data: [
        { name: "command", supportedFormats: ["pcm"] },
        { name: "edge", supportedFormats: ["mp3", "wav"] },
      ],
    } as never);

    const TTSPage = (await import("../components/views/TTSPage")).default;
    const { getByTestId, unmount } = render(
      <MemoryRouter>
        <TTSPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(getByTestId("voice-selector").textContent).toBe("edge|mp3");
    });
    expect(getByTestId("tts-playground").textContent).toBe("edge|mp3");
    unmount();
  });
});
