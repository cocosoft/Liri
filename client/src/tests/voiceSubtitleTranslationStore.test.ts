/**
 * 实时字幕自动翻译状态机回归（Issue #1781）
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const translateSubtitleTextMock = vi.hoisted(() => vi.fn());

vi.mock("../services/translateService", () => ({
  translateSubtitleText: (...args: unknown[]) =>
    translateSubtitleTextMock(...args),
}));

import { useVoiceStore } from "../stores/voiceStore";

function seedSettings(
  subtitleAutoTranslate: boolean,
  outputLanguage = "en-US",
) {
  useVoiceStore.setState({
    settings: {
      config: {
        provider: "webapi",
        wakeWordEnabled: false,
        wakeWord: "",
        autoPlayTTS: false,
        voiceId: "",
        inputLanguage: "zh-CN",
        outputLanguage,
        sttProviderId: "local",
        subtitleAutoTranslate,
      },
      wakeWords: [],
      hotkeys: {},
    },
    translatedText: "",
    subtitleTargetLang: null,
    translationError: null,
    translationStatus: "idle",
  });
}

describe("voiceStore.translateSubtitle（Issue #1781）", () => {
  beforeEach(() => {
    translateSubtitleTextMock.mockReset();
    useVoiceStore.getState().resetSubtitleTranslation();
  });

  it("关闭自动翻译时不调用翻译接口且不展示译文", async () => {
    seedSettings(false);
    await useVoiceStore.getState().translateSubtitle("你好");

    expect(translateSubtitleTextMock).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().translatedText).toBe("");
    expect(useVoiceStore.getState().translationStatus).toBe("idle");
  });

  it("开启后使用输出语言作为目标语言并更新译文", async () => {
    seedSettings(true, "ja-JP");
    translateSubtitleTextMock.mockResolvedValue({
      translatedText: "こんにちは",
    });

    await useVoiceStore.getState().translateSubtitle("你好");

    expect(translateSubtitleTextMock).toHaveBeenCalledWith(
      "你好",
      "ja-JP",
      "auto",
    );
    expect(useVoiceStore.getState().translatedText).toBe("こんにちは");
    expect(useVoiceStore.getState().subtitleTargetLang).toBe("ja-JP");
    expect(useVoiceStore.getState().translationStatus).toBe("done");
  });

  it("翻译失败时保留可恢复错误状态且不阻断原文字幕", async () => {
    seedSettings(true, "en-US");
    translateSubtitleTextMock.mockRejectedValue(new Error("未配置翻译模型"));

    await useVoiceStore.getState().translateSubtitle("你好");

    expect(useVoiceStore.getState().finalText).toBe("");
    expect(useVoiceStore.getState().translatedText).toBe("");
    expect(useVoiceStore.getState().translationStatus).toBe("error");
    expect(useVoiceStore.getState().translationError).toContain(
      "未配置翻译模型",
    );
  });

  it("新录音重置会丢弃旧翻译请求的迟到结果", async () => {
    seedSettings(true, "en-US");
    let resolveFirst!: (value: { translatedText: string }) => void;
    translateSubtitleTextMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );

    const pending = useVoiceStore.getState().translateSubtitle("你好");
    useVoiceStore.getState().resetSubtitleTranslation();
    resolveFirst({ translatedText: "旧译文" });
    await pending;

    expect(useVoiceStore.getState().translatedText).toBe("");
    expect(useVoiceStore.getState().translationStatus).toBe("idle");
  });
});
