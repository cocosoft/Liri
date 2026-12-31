/**
 * voiceStore.startRecording 错误残留回归（Issue #1564）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";
import { voiceService } from "../services/voiceService";

beforeEach(() => {
  // 避免 connectWebSocket 读取设置时发起真实网络请求，导致测试在 CI 上受网络/超时影响
  vi.spyOn(voiceService, "getSettings").mockRejectedValue(new Error("offline"));
  // 模拟 WebSocket 已建立连接（测试只验证 startSession 成功后错误状态清除）
  vi.spyOn(useVoiceStore.getState(), "connectWebSocket").mockImplementation(
    async () => {
      useVoiceStore.setState({
        wsConnected: true,
        sessionState: "connected",
        error: "stale connect error",
      });
    },
  );
  useVoiceStore.setState({
    isRecording: false,
    isProcessing: false,
    wsConnected: false,
    currentSession: null,
    sessionState: "idle",
    error: null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useVoiceStore.setState({
    isRecording: false,
    isProcessing: false,
    wsConnected: false,
    currentSession: null,
    sessionState: "idle",
    error: null,
  });
});

describe("voiceStore.startRecording 错误状态", () => {
  it("startSession 成功后清除 connectWebSocket 残留的未接入错误", async () => {
    const startSpy = vi
      .spyOn(voiceService, "startSession")
      .mockResolvedValue({ id: "session-1" } as never);

    await useVoiceStore.getState().startRecording();

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(useVoiceStore.getState().isRecording).toBe(true);
    expect(useVoiceStore.getState().currentSession?.id).toBe("session-1");
    expect(useVoiceStore.getState().error).toBeNull();
  });

  it("startSession 失败时保持 isRecording=false 且报错", async () => {
    vi.spyOn(voiceService, "startSession").mockRejectedValue(
      new Error("session failed"),
    );

    await useVoiceStore.getState().startRecording();

    expect(useVoiceStore.getState().isRecording).toBe(false);
    expect(useVoiceStore.getState().error).toContain("session failed");
  });
});
