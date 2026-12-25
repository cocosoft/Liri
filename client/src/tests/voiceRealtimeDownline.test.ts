/**
 * 实时/唤醒下线闭环回归（P0-06/P0-07）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";

beforeEach(() => {
  useVoiceStore.setState({
    wsConnected: false,
    wakeWsConnected: false,
    wakeWordListening: false,
    error: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("real-time / wake downline", () => {
  it("connectWebSocket 不发起 /voice WS 连接并显式失败", async () => {
    const wsSpy = vi.fn();
    vi.stubGlobal("WebSocket", wsSpy);

    await useVoiceStore.getState().connectWebSocket();

    expect(wsSpy).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().wsConnected).toBe(false);
    expect(useVoiceStore.getState().error).toContain("未接入");
  });

  it("connectWakeWordWebSocket 不发起 /wake WS 连接并显式失败", async () => {
    const wsSpy = vi.fn();
    vi.stubGlobal("WebSocket", wsSpy);

    await useVoiceStore.getState().connectWakeWordWebSocket();

    expect(wsSpy).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().wakeWsConnected).toBe(false);
    expect(useVoiceStore.getState().wakeWordListening).toBe(false);
    expect(useVoiceStore.getState().error).toContain("未接入");
  });
});
