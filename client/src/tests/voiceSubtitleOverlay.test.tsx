/**
 * 语音字幕覆盖层自动隐藏回归（Issue #1374）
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
