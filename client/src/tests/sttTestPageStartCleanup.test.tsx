/**
 * STTTestPage 启动失败资源清理回归（Issue #1734）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import STTTestPage from "../components/views/STTTestPage";
import { voiceService } from "../services/voiceService";

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

function setMediaDevices(value: unknown): void {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

function makeStream() {
  const stop = vi.fn();
  const stream = {
    getTracks: () => [{ stop }],
  } as unknown as MediaStream;
  return { stream, stop };
}

beforeEach(() => {
  vi.spyOn(voiceService, "getProviders").mockResolvedValue(["local"]);
  setMediaDevices({
    getUserMedia: vi.fn().mockResolvedValue(makeStream().stream),
    enumerateDevices: vi.fn().mockResolvedValue([]),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    setMediaDevices(undefined);
  }
});

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(text),
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe("STTTestPage 启动失败资源清理", () => {
  it("录音启动时 AudioContext 构造失败仍停止麦克风轨道", async () => {
    const { stream, stop } = makeStream();
    setMediaDevices({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      enumerateDevices: vi.fn().mockResolvedValue([]),
    });
    class ThrowingAudioContext {
      constructor() {
        throw new Error("audio context failed");
      }
    }
    vi.stubGlobal("AudioContext", ThrowingAudioContext);

    const { container, unmount } = render(<STTTestPage />);
    fireEvent.click(findButton(container, "开始录音"));
    await waitFor(() => {
      expect(stop).toHaveBeenCalled();
    });
    unmount();
  });

  it("流式启动时 WebSocket 连接失败仍停止麦克风轨道", async () => {
    const { stream, stop } = makeStream();
    setMediaDevices({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      enumerateDevices: vi.fn().mockResolvedValue([]),
    });
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 0;
        onopen: (() => void) | null = null;
        onmessage: ((e: MessageEvent) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          queueMicrotask(() => {
            this.onerror?.();
            this.onclose?.();
          });
        }
        send() {}
        close() {}
      },
    );

    const { container, unmount } = render(<STTTestPage />);
    fireEvent.click(findButton(container, "开始流式识别"));
    await waitFor(() => {
      expect(stop).toHaveBeenCalled();
    });
    unmount();
  });
});
