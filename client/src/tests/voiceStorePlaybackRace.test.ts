/**
 * voiceStore.playResponse 并发播放竞态回归（Issue #1668）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";

let instances: FakeAudio[] = [];

class FakeAudio {
  src: string;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  playResolve: (() => void) | null = null;
  playReject: ((err: Error) => void) | null = null;
  constructor(src?: string) {
    this.src = src ?? "";
    instances.push(this);
  }
  play(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.playResolve = resolve;
      this.playReject = reject;
    });
  }
  pause(): void {}
}

beforeEach(() => {
  instances = [];
  vi.stubGlobal("Audio", FakeAudio as unknown as typeof Audio);
  useVoiceStore.setState({ isPlaying: false, error: null });
});

afterEach(() => {
  useVoiceStore.getState().stopPlayback();
  useVoiceStore.setState({ isPlaying: false, error: null });
  vi.unstubAllGlobals();
  instances = [];
});

describe("voiceStore.playResponse 并发播放竞态", () => {
  it("旧音频 play 拒绝/onended 不覆盖新播放状态", async () => {
    const play1 = useVoiceStore.getState().playResponse("a1");
    await Promise.resolve();
    expect(instances).toHaveLength(1);
    const audio1 = instances[0]!;

    const play2 = useVoiceStore.getState().playResponse("a2");
    await Promise.resolve();
    expect(instances).toHaveLength(2);
    const audio2 = instances[1]!;

    audio2.playResolve?.();
    await play2;
    expect(useVoiceStore.getState().isPlaying).toBe(true);

    audio1.playReject?.(new Error("play interrupted"));
    await play1;
    expect(useVoiceStore.getState().isPlaying).toBe(true);
    expect(useVoiceStore.getState().error).toBeNull();

    audio1.onended?.();
    expect(useVoiceStore.getState().isPlaying).toBe(true);

    audio2.onended?.();
    expect(useVoiceStore.getState().isPlaying).toBe(false);
  });
});
