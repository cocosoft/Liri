/**
 * 前端语音播放生命周期回归（P1-11）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";

interface FakeAudioInstance {
  src: string;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
  onended: (() => void) | null;
  onerror: (() => void) | null;
}

const instances: FakeAudioInstance[] = [];

class FakeAudio implements FakeAudioInstance {
  src: string;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(src: string) {
    this.src = src;
    instances.push(this);
  }
}

beforeEach(() => {
  instances.length = 0;
  useVoiceStore.setState({ isPlaying: false, error: null });
  vi.stubGlobal("Audio", FakeAudio);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("voiceStore playback", () => {
  it('新的 playResponse 会停止上一段音频，stopPlayback 会真正 pause 并清空', async () => {
    await useVoiceStore.getState().playResponse("data:audio/mpeg;base64,AAA");
    expect(instances).toHaveLength(1);

    await useVoiceStore.getState().playResponse("data:audio/mpeg;base64,BBB");
    expect(instances).toHaveLength(2);
    expect(instances[0]!.pause).toHaveBeenCalledTimes(1);

    useVoiceStore.getState().stopPlayback();
    expect(instances[1]!.pause).toHaveBeenCalledTimes(1);
    expect(instances[1]!.src).toBe("");
    expect(useVoiceStore.getState().isPlaying).toBe(false);
  });
});
