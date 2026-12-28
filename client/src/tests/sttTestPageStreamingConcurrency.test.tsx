/**
 * STTTestPage 流式识别启动防重入回归（Issue #1740）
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

class FakeAudioContext {
  destination = {};
  audioWorklet = { addModule: vi.fn().mockResolvedValue(undefined) };
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createScriptProcessor() {
    return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null };
  }
  close = vi.fn().mockResolvedValue(undefined);
}

class FakeAudioWorkletNode {
  port = {
    onmessage: null as ((e: MessageEvent) => void) | null,
    close: vi.fn(),
  };
  connect = vi.fn();
  disconnect = vi.fn();
}

let wsCount = 0;

beforeEach(() => {
  wsCount = 0;
  vi.spyOn(voiceService, "getProviders").mockResolvedValue(["local"]);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:test-worklet"),
    configurable: true,
    writable: true,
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
        wsCount++;
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send() {}
      close() {}
    },
  );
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

describe("STTTestPage 流式启动防重入", () => {
  it("快速双击开始流式识别只发起一次 getUserMedia/WebSocket", async () => {
    const pending: { resolveStream?: (value: MediaStream) => void } = {};
    const stream = {
      getTracks: () => [{ stop: vi.fn() }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          pending.resolveStream = resolve;
        }),
    );
    setMediaDevices({
      getUserMedia,
      enumerateDevices: vi.fn().mockResolvedValue([]),
    });

    const { container, unmount } = render(<STTTestPage />);
    const startButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("开始流式识别"),
    )!;
    fireEvent.click(startButton);
    fireEvent.click(startButton);
    await Promise.resolve();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    pending.resolveStream?.(stream);
    await waitFor(() => {
      expect(wsCount).toBe(1);
    });
    unmount();
  });
});
