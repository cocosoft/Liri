/**
 * STT 测试页字幕翻译与双语下载回归（Issue #1781）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { fireEvent, render, waitFor } from "@testing-library/react";

const postMock = vi.hoisted(() => vi.fn());
const getProvidersMock = vi.hoisted(() => vi.fn());
const transcribeMock = vi.hoisted(() => vi.fn());
const translateSubtitleTextMock = vi.hoisted(() => vi.fn());

vi.mock("../services/httpClient", () => ({
  http: {
    post: (...args: unknown[]) => postMock(...args),
  },
}));

vi.mock("../services/voiceService", () => ({
  voiceService: {
    getProviders: (...args: unknown[]) => getProvidersMock(...args),
    transcribe: (...args: unknown[]) => transcribeMock(...args),
  },
  createSTTStream: vi.fn(),
}));

vi.mock("../services/translateService", () => ({
  translateSubtitleText: (...args: unknown[]) =>
    translateSubtitleTextMock(...args),
  translateText: vi.fn(),
}));

import STTTestPage from "../components/views/STTTestPage";

beforeEach(() => {
  postMock.mockReset();
  getProvidersMock.mockReset();
  transcribeMock.mockReset();
  translateSubtitleTextMock.mockReset();
  getProvidersMock.mockResolvedValue(["local"]);
  if (!URL.createObjectURL) {
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:test"),
      writable: true,
    });
  }
  if (!URL.revokeObjectURL) {
    Object.defineProperty(URL, "revokeObjectURL", {
      value: vi.fn(),
      writable: true,
    });
  }
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      enumerateDevices: vi.fn().mockResolvedValue([]),
      getUserMedia: vi.fn(),
    },
    configurable: true,
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

async function selectMediaFile(container: HTMLElement, file: File) {
  const input = container.querySelector(
    'input[type="file"]',
  ) as HTMLInputElement | null;
  expect(input).not.toBeNull();
  fireEvent.change(input!, { target: { files: [file] } });
}

describe("STTTestPage 字幕自动翻译（Issue #1781）", () => {
  it("视频字幕请求携带 targetLang/autoTranslate/bilingual 并展示译文与双语下载", async () => {
    postMock.mockResolvedValue({
      ok: true,
      data: {
        id: "sub-1",
        text: "你好世界",
        language: "zh",
        duration: 3,
        segments: [{ index: 1, start: 0, end: 3, text: "你好世界" }],
        translatedText: "Hello world",
        translatedSegments: [
          { index: 1, start: 0, end: 3, text: "Hello world" },
        ],
        targetLang: "en-US",
        downloadSrt: "/v1/media/subtitle/sub-1/download?format=srt",
        downloadTxt: "/v1/media/subtitle/sub-1/download?format=txt",
        downloadTranslatedSrt:
          "/v1/media/subtitle/sub-1/download?format=translated-srt",
        downloadTranslatedTxt:
          "/v1/media/subtitle/sub-1/download?format=translated-txt",
        downloadBilingualSrt:
          "/v1/media/subtitle/sub-1/download?format=bilingual-srt",
        downloadBilingualTxt:
          "/v1/media/subtitle/sub-1/download?format=bilingual-txt",
      },
    });

    const { container, getByLabelText, getByRole } = render(<STTTestPage />);
    await act(async () => {
      await Promise.resolve();
    });
    await selectMediaFile(
      container,
      new File(["fake-video"], "demo.mp4", { type: "video/mp4" }),
    );

    fireEvent.click(getByLabelText("自动翻译字幕"));
    fireEvent.change(getByLabelText("目标语言"), {
      target: { value: "en-US" },
    });
    fireEvent.click(getByRole("button", { name: "执行转录" }));

    await waitFor(() => {
      expect(postMock).toHaveBeenCalled();
    });
    const [url, formData] = postMock.mock.calls[0] as [string, FormData];
    expect(url).toBe("/v1/media/subtitle");
    expect(formData.get("targetLang")).toBe("en-US");
    expect(formData.get("autoTranslate")).toBe("true");
    expect(formData.get("bilingual")).toBe("true");

    await waitFor(() => {
      expect(container.textContent).toContain("你好世界");
      expect(container.textContent).toContain("Hello world");
      expect(container.textContent).toContain("下载译文 SRT");
      expect(container.textContent).toContain("下载双语 SRT");
      expect(container.textContent).toContain("下载双语 TXT");
    });
    const bilingualLink = Array.from(container.querySelectorAll("a")).find(
      (a) => a.textContent?.includes("下载双语 SRT"),
    );
    expect(bilingualLink?.getAttribute("href")).toContain(
      "format=bilingual-srt",
    );
  });

  it("音频转录后翻译失败时展示可恢复错误且保留原文结果", async () => {
    transcribeMock.mockResolvedValue({
      text: "你好世界",
      confidence: 0.95,
      isFinal: true,
      language: "zh",
      duration: 2,
    });
    translateSubtitleTextMock.mockRejectedValue(new Error("未配置翻译模型"));

    const { container, getByLabelText, getByRole } = render(<STTTestPage />);
    await act(async () => {
      await Promise.resolve();
    });
    await selectMediaFile(
      container,
      new File(["fake-audio"], "demo.wav", { type: "audio/wav" }),
    );

    fireEvent.click(getByLabelText("自动翻译字幕"));
    fireEvent.change(getByLabelText("目标语言"), {
      target: { value: "en-US" },
    });
    fireEvent.click(getByRole("button", { name: "执行转录" }));

    await waitFor(() => {
      expect(transcribeMock).toHaveBeenCalled();
      expect(translateSubtitleTextMock).toHaveBeenCalledWith(
        "你好世界",
        "en-US",
        "auto",
      );
      expect(container.textContent).toContain("你好世界");
      expect(container.textContent).toContain("翻译失败：未配置翻译模型");
    });
  });
});
