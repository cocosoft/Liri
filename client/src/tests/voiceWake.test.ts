/**
 * 唤醒诚实化止血回归（P0-07）
 *
 * 音频源尚未接入时，前端不得发起 /v1/voice/wake/start 或 /wake WS 连接，
 * 也不得显示已启用/监听中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";
import { http } from "../services/httpClient";

beforeEach(() => {
  useVoiceStore.setState({
    wakeWordEnabled: false,
    wakeWordListening: false,
    wakeWordTriggered: null,
    wakeWordTriggers: [],
    wakeWsConnected: false,
    error: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("voiceStore 唤醒止血", () => {
  it("toggleWakeWord 不请求后端、不连 /wake WS，且保持未启用并给出原因", async () => {
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { status: "listening" },
    } as never);
    const webSocketSpy = vi.fn();
    vi.stubGlobal("WebSocket", webSocketSpy);

    await useVoiceStore.getState().toggleWakeWord();

    expect(postSpy).not.toHaveBeenCalled();
    expect(webSocketSpy).not.toHaveBeenCalled();
    const state = useVoiceStore.getState();
    expect(state.wakeWordEnabled).toBe(false);
    expect(state.wakeWordListening).toBe(false);
    expect(state.error).toContain("音频源");
  });

  it("setWakeWordTriggers 仅更新本地配置，不触发 Wake start", async () => {
    const postSpy = vi.spyOn(http, "post").mockResolvedValue({
      ok: true,
      data: { status: "listening" },
    } as never);

    await useVoiceStore.getState().setWakeWordTriggers(["hello liri"]);

    expect(postSpy).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().wakeWordTriggers).toEqual(["hello liri"]);
    expect(useVoiceStore.getState().wakeWordListening).toBe(false);
  });
});
