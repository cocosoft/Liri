/**
 * 语音字幕覆盖层自动隐藏回归（Issue #1374）+ 译文展示（Issue #1781）
 */
import { afterEach, describe, expect, it } from "vitest";
import { render, waitFor } from "@testing-library/react";
import VoiceSubtitleOverlay from "../components/VoiceSubtitleOverlay";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("VoiceSubtitleOverlay 自动隐藏", () => {
  it("done 状态且 finalText 非空时，超过 autoHideTimeout 后自动隐藏", async () => {
    const { container } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好世界"
        audioLevel={0}
        status="done"
        isDark={false}
        autoHideTimeout={50}
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("你好世界");
    });

    await waitFor(
      () => {
        expect(container.firstChild).toBeNull();
      },
      { timeout: 1000 },
    );
  });

  it("listening 状态显示（含空内容等待占位），idle 状态隐藏", async () => {
    const { container, rerender } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText=""
        audioLevel={30}
        status="listening"
        isDark={false}
      />,
    );

    await waitFor(() => {
      expect(container.firstChild).not.toBeNull();
    });

    rerender(
      <VoiceSubtitleOverlay
        interimText=""
        finalText=""
        audioLevel={0}
        status="idle"
        isDark={false}
      />,
    );

    await waitFor(() => {
      expect(container.firstChild).toBeNull();
    });
  });
});

describe("VoiceSubtitleOverlay 翻译异步更新（issue #2216）", () => {
  it("自动隐藏后翻译状态更新不会重新弹出字幕", async () => {
    const { container, rerender } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好"
        translatedText=""
        audioLevel={0}
        status="done"
        isDark={false}
        autoHideTimeout={20}
      />,
    );
    await waitFor(
      () => {
        expect(container.firstChild).toBeNull();
      },
      { timeout: 1000 },
    );
    rerender(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好"
        translatedText="Hello"
        translationStatus="done"
        audioLevel={0}
        status="done"
        isDark={false}
        autoHideTimeout={20}
      />,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(container.firstChild).toBeNull();
  });
});

describe("VoiceSubtitleOverlay 字幕译文展示（Issue #1781）", () => {
  it("同时展示原文与译文行并标注目标语言", async () => {
    const { container } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好世界"
        translatedText="Hello world"
        targetLang="en-US"
        audioLevel={0}
        status="done"
        isDark={false}
        autoHideTimeout={5000}
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("你好世界");
      expect(container.textContent).toContain("Hello world");
      expect(container.textContent).toContain("en-US");
    });
  });

  it("翻译失败时展示可恢复错误且不丢原文字幕", async () => {
    const { container } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好世界"
        translatedText=""
        translationError="翻译模型未配置"
        targetLang="en-US"
        translationStatus="error"
        audioLevel={0}
        status="done"
        isDark={false}
        autoHideTimeout={5000}
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("你好世界");
      expect(container.textContent).toContain("翻译模型未配置");
    });
  });

  it("翻译中状态展示 loading 提示", async () => {
    const { container } = render(
      <VoiceSubtitleOverlay
        interimText=""
        finalText="你好世界"
        translationStatus="translating"
        targetLang="en-US"
        audioLevel={0}
        status="listening"
        isDark={false}
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("正在翻译字幕");
    });
  });
});
