/**
 * pcmCollector 初始化失败清理回归（Issue #1733）
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPcmCollector } from "../utils/pcmCollector";

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeStream(stop: ReturnType<typeof vi.fn>): MediaStream {
  return {
    getTracks: () => [{ stop }],
  } as unknown as MediaStream;
}

class FailingAudioContext {
  destination = {};
  createMediaStreamSource() {
    throw new Error("source failed");
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe("pcmCollector 初始化失败轨道清理", () => {
  it("stopTracks=true 初始化失败仍停止麦克风轨道", async () => {
    vi.stubGlobal("AudioContext", FailingAudioContext);
    const trackStop = vi.fn();
    await expect(
      startPcmCollector(makeStream(trackStop), {
        onPcm: vi.fn(),
        stopTracks: true,
      }),
    ).rejects.toThrow("source failed");
    expect(trackStop).toHaveBeenCalled();
  });

  it("stopTracks=false 初始化失败不停止调用方管理的轨道", async () => {
    vi.stubGlobal("AudioContext", FailingAudioContext);
    const trackStop = vi.fn();
    await expect(
      startPcmCollector(makeStream(trackStop), {
        onPcm: vi.fn(),
      }),
    ).rejects.toThrow("source failed");
    expect(trackStop).not.toHaveBeenCalled();
  });
});
