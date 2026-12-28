/**
 * STTTestPage 录音中卸载资源清理回归（Issue #1737）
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

let recorderInstances: Array<{
  state: string;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}> = [];

class FakeAudioContext {
  destination = {};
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
  close = vi.fn().mockResolvedValue(undefined);
}

beforeEach(() => {
  recorderInstances = [];
  vi.spyOn(voiceService, "getProviders").mockResolvedValue(["local"]);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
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
        recorderInstances.push(this);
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

describe("STTTestPage 录音中卸载清理", () => {
  it("卸载时停止 MediaRecorder 并释放麦克风轨道", async () => {
    const trackStop = vi.fn();
    const stream = {
      getTracks: () => [{ stop: trackStop }],
    } as unknown as MediaStream;
    setMediaDevices({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      enumerateDevices: vi.fn().mockResolvedValue([]),
    });

    const { container, unmount } = render(<STTTestPage />);
    const startButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("开始录音"),
    );
    expect(startButton).toBeDefined();
    fireEvent.click(startButton!);

    await waitFor(() => {
      expect(recorderInstances).toHaveLength(1);
      expect(recorderInstances[0]!.start).toHaveBeenCalled();
    });

    unmount();

    expect(recorderInstances[0]!.stop).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
  });
});
