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
  it("已有连接 + startSession 成功后清除残留错误并进入录音", async () => {
    useVoiceStore.setState({ wsConnected: true, error: "未接入" });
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
    useVoiceStore.setState({ wsConnected: true });
    vi.spyOn(voiceService, "startSession").mockRejectedValue(
      new Error("session failed"),
    );

    await useVoiceStore.getState().startRecording();

    expect(useVoiceStore.getState().isRecording).toBe(false);
    expect(useVoiceStore.getState().error).toContain("session failed");
  });

  it("WS 连接失败时不调用 startSession 并回滚 isRecording", async () => {
    vi.spyOn(useVoiceStore.getState(), "connectWebSocket").mockResolvedValue(
      undefined,
    );
    const startSpy = vi
      .spyOn(voiceService, "startSession")
      .mockResolvedValue({ id: "session-1" } as never);

    await useVoiceStore.getState().startRecording();

    expect(startSpy).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().isRecording).toBe(false);
    expect(useVoiceStore.getState().error).toBe("实时语音连接失败");
  });
});
