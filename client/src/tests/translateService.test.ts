/**
 * 翻译服务统一调用入口回归（Issue #1781）
 *
 * 实时字幕/STT 页面统一经 translateSubtitleText 调用后端 /v1/translate，
 * 不再依赖聊天提示词伪造翻译；失败与空译文必须显式报错。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const postMock = vi.hoisted(() => vi.fn());

vi.mock("../services/httpClient", () => ({
  http: {
    post: (...args: unknown[]) => postMock(...args),
  },
}));

import {
  translateSubtitleText,
  translateText,
} from "../services/translateService";

describe("translateService（Issue #1781）", () => {
  beforeEach(() => {
    postMock.mockReset();
  });

  it("translateText 调用 /v1/translate 并解包 { data } 结果", async () => {
    postMock.mockResolvedValue({
      ok: true,
      data: {
        data: {
          id: "t-1",
          sourceText: "你好",
          translatedText: "Hello",
          sourceLang: "zh",
          targetLang: "en",
          model: "m",
          durationMs: 12,
          createdAt: 1,
        },
      },
    });

    const result = await translateText("你好", {
      targetLang: "en",
      sourceLang: "auto",
    });

    expect(postMock).toHaveBeenCalledWith("/v1/translate", {
      text: "你好",
      sourceLang: "auto",
      targetLang: "en",
    });
    expect(result.translatedText).toBe("Hello");
  });

  it("translateSubtitleText 使用 auto 源语言与指定目标语言", async () => {
    postMock.mockResolvedValue({
      ok: true,
      data: { data: { translatedText: "Good morning" } },
    });

    const result = await translateSubtitleText("早上好", "en-US");
    expect(postMock).toHaveBeenCalledWith("/v1/translate", {
      text: "早上好",
      sourceLang: "auto",
      targetLang: "en-US",
    });
    expect(result.translatedText).toBe("Good morning");
  });

  it("后端返回 ok:false 时抛出可读错误", async () => {
    postMock.mockResolvedValue({
      ok: false,
      error: { code: "TRANSLATION_NO_MODEL", message: "未配置翻译模型" },
    });

    await expect(translateSubtitleText("你好", "en")).rejects.toThrow(
      "未配置翻译模型",
    );
  });

  it("空译文视为失败，不返回静默空结果", async () => {
    postMock.mockResolvedValue({
      ok: true,
      data: { data: { translatedText: "   " } },
    });

    await expect(translateSubtitleText("你好", "en")).rejects.toThrow();
  });
});
