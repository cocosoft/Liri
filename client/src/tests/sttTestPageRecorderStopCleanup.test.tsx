/**
 * STTTestPage MediaRecorder onstop 自停止清理回归（Issue #1744）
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

const recorderInstances: Array<{
  state: string;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  onstop: (() => void) | null;
}> = [];
const audioContextInstances: Array<{ close: ReturnType<typeof vi.fn> }> = [];
let cancelRafSpy: ReturnType<typeof vi.fn>;

class FakeAudioContext {
  destination = {};
  close = vi.fn().mockResolvedValue(undefined);
  constructor() {
    audioContextInstances.push(this);
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createAnalyser() {
    return {
      fftSize: 64,
      frequencyBinCount: 32,
      connect: vi.fn(),
      getByteFrequencyData: vi.fn(),
    };
  }
}

beforeEach(() => {
  recorderInstances.length = 0;
  audioContextInstances.length = 0;
  vi.spyOn(voiceService, "getProviders").mockResolvedValue(["local"]);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  cancelRafSpy = vi.fn();
  vi.stubGlobal("cancelAnimationFrame", cancelRafSpy);
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:test-audio"),
    configurable: true,
    writable: true,
  });
  vi.stubGlobal(
    "MediaRecorder",
    class {
      static isTypeSupported = vi.fn(() => true);
      state: "inactive" | "recording" = "inactive";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start = vi.fn(() => {
        this.state = "recording";
      });
      stop = vi.fn(() => {
        this.state = "inactive";
        this.onstop?.();
      });
      constructor() {
        recorderInstances.push(
          this as unknown as (typeof recorderInstances)[number],
        );
      }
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

describe("STTTestPage recorder onstop 自停止清理", () => {
  it("onstop 触发时复位 isRecording 并关闭 AudioContext/取消 rAF", async () => {
    const stream = {
      getTracks: () => [{ stop: vi.fn() }],
    } as unknown as MediaStream;
    setMediaDevices({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      enumerateDevices: vi.fn().mockResolvedValue([]),
    });

    const { container, unmount } = render(<STTTestPage />);
    const startButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("开始录音"),
    );
    fireEvent.click(startButton!);

    await waitFor(() => {
      expect(recorderInstances).toHaveLength(1);
      expect(recorderInstances[0]!.start).toHaveBeenCalled();
      expect(container.textContent).toContain("停止录音");
    });

    cancelRafSpy.mockClear();
    audioContextInstances[0]!.close.mockClear();
    recorderInstances[0]!.onstop?.();

    await waitFor(() => {
      expect(container.textContent).toContain("开始录音");
    });
    expect(audioContextInstances[0]!.close).toHaveBeenCalled();
    expect(cancelRafSpy).toHaveBeenCalled();
    unmount();
  });
});
