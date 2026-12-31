/**
 * #1779：/voice 实时语音前端接入回归。
 *
 * 覆盖：subprotocol 鉴权、session.config、协议事件（字幕/audio.delta/状态/错误/结束）、
 * 断开清理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "../stores/voiceStore";
import { setApiSecret } from "../services/backendUrl";
import { STORAGE_KEYS } from "../constants/storage";

interface FakeWs {
  url: string;
  protocols: string[] | undefined;
  readyState: number;
  sent: Array<string | Uint8Array>;
  close: ReturnType<typeof vi.fn>;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

const wsInstances: FakeWs[] = [];

class FakeWebSocket implements FakeWs {
  static OPEN = 1;
  readyState = 0;
  sent: Array<string | Uint8Array> = [];
  close = vi.fn(() => {
    this.readyState = 3;
  });
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  protocols: string[] | undefined;
  constructor(
    public url: string,
    protocols?: string[],
  ) {
    this.protocols = protocols;
    wsInstances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
}

const audioStarts: Array<{ rate: number }> = [];

class FakeAudioContext {
  currentTime = 0;
  destination = {};
  createBuffer(_channels: number, length: number, rate: number) {
    audioStarts.push({ rate });
    const data = new Float32Array(length);
    return {
      duration: length / rate,
      getChannelData: () => data,
    };
  }
  createBufferSource() {
    return { buffer: null, connect: vi.fn(), start: vi.fn() };
  }
  close = vi.fn().mockResolvedValue(undefined);
}

beforeEach(() => {
  wsInstances.length = 0;
  audioStarts.length = 0;
  localStorage.clear();
  localStorage.setItem(STORAGE_KEYS.authToken, "session-token");
  setApiSecret("test-secret");
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  useVoiceStore.setState({
    settings: {
      config: { provider: "gemini", voiceId: "Kore", inputLanguage: "zh-CN" },
      wakeWords: [],
      hotkeys: {},
    } as never,
    wsConnected: false,
    sessionState: "idle",
    isPlaying: false,
    interimText: "",
    finalText: "",
    subtitleStatus: "idle",
    error: null,
  });
});

afterEach(() => {
  useVoiceStore.getState().disconnectWebSocket();
  setApiSecret("");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#1779 /voice 实时会话客户端", () => {
  it("建立 /voice WS（带鉴权子协议）并发送 session.config", async () => {
    await useVoiceStore.getState().connectWebSocket();
    const ws = wsInstances[0];
    expect(ws).toBeDefined();
    expect(ws!.url).toContain("/voice");
    expect(ws!.protocols).toEqual([
      "liri-auth-test-secret",
      "liri-session-session-token",
    ]);
    const state = useVoiceStore.getState();
    expect(state.wsConnected).toBe(true);
    expect(state.sessionState).toBe("connected");
    const configMsg = JSON.parse(String(ws!.sent[0]));
    expect(configMsg).toMatchObject({
      type: "session.config",
      provider: "gemini",
      voice: "Kore",
    });
  });

  it("处理 transcript/audio/error/session 事件并更新 store", async () => {
    await useVoiceStore.getState().connectWebSocket();
    const ws = wsInstances[0]!;
    ws.onmessage?.({
      data: JSON.stringify({ type: "session.ready", sessionId: "s1" }),
    });
    ws.onmessage?.({
      data: JSON.stringify({ type: "transcript.delta", delta: "你好" }),
    });
    expect(useVoiceStore.getState().interimText).toBe("你好");
    ws.onmessage?.({
      data: JSON.stringify({ type: "transcript.done", text: "你好世界" }),
    });
    expect(useVoiceStore.getState().finalText).toBe("你好世界");
    expect(useVoiceStore.getState().subtitleStatus).toBe("done");

    // 2 个采样点的 PCM16 base64
    const pcm = Buffer.alloc(4);
    pcm.writeInt16LE(16384, 0);
    pcm.writeInt16LE(-16384, 2);
    ws.onmessage?.({
      data: JSON.stringify({
        type: "audio.delta",
        data: pcm.toString("base64"),
      }),
    });
    expect(useVoiceStore.getState().isPlaying).toBe(true);
    expect(audioStarts[0]?.rate).toBe(24000);

    ws.onmessage?.({
      data: JSON.stringify({ type: "session.state_change", state: "active" }),
    });
    expect(useVoiceStore.getState().sessionState).toBe("active");
    ws.onmessage?.({
      data: JSON.stringify({ type: "error", message: "provider failed" }),
    });
    expect(useVoiceStore.getState().error).toContain("provider failed");
    ws.onmessage?.({
      data: JSON.stringify({
        type: "session.ended",
        summary: "done",
        duration: 1,
      }),
    });
    expect(useVoiceStore.getState().wsConnected).toBe(false);
    expect(useVoiceStore.getState().sessionState).toBe("disconnected");
  });

  it("disconnectWebSocket 关闭连接并清理状态", async () => {
    await useVoiceStore.getState().connectWebSocket();
    const ws = wsInstances[0]!;
    useVoiceStore.getState().disconnectWebSocket();
    expect(ws.close).toHaveBeenCalled();
    expect(useVoiceStore.getState().wsConnected).toBe(false);
    expect(useVoiceStore.getState().sessionState).toBe("idle");
  });

  it("WS 异常关闭/主动断开/session.ended 均复位 isRecording", async () => {
    await useVoiceStore.getState().connectWebSocket();
    const ws1 = wsInstances[0]!;
    useVoiceStore.setState({ isRecording: true });
    ws1.onclose?.();
    expect(useVoiceStore.getState().isRecording).toBe(false);

    await useVoiceStore.getState().connectWebSocket();
    const ws2 = wsInstances[1]!;
    useVoiceStore.setState({ isRecording: true });
    useVoiceStore.getState().disconnectWebSocket();
    expect(useVoiceStore.getState().isRecording).toBe(false);
    expect(ws2.close).toHaveBeenCalled();

    await useVoiceStore.getState().connectWebSocket();
    const ws3 = wsInstances[2]!;
    useVoiceStore.setState({ isRecording: true });
    ws3.onmessage?.({
      data: JSON.stringify({
        type: "session.ended",
        summary: "done",
        duration: 1,
      }),
    });
    expect(useVoiceStore.getState().isRecording).toBe(false);
  });

  it("不支持的 provider 明确报错且不建立连接", async () => {
    useVoiceStore.setState({
      settings: {
        config: { provider: "webapi" },
        wakeWords: [],
        hotkeys: {},
      } as never,
    });
    await useVoiceStore.getState().connectWebSocket();
    expect(wsInstances).toHaveLength(0);
    expect(useVoiceStore.getState().wsConnected).toBe(false);
    expect(useVoiceStore.getState().error).toContain("Gemini / OpenAI");
  });
});
