/**
 * #1780：唤醒词音频闭环前端回归。
 *
 * 覆盖：toggle 启停生命周期（getUserMedia/pcmCollector/WS/start/stop）、
 * wakeword_detected 状态更新、权限/连接/启动失败清理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const collectorMock = vi.hoisted(() => ({
  startPcmCollector: vi.fn(),
}));

vi.mock("../utils/pcmCollector", () => ({
  startPcmCollector: collectorMock.startPcmCollector,
}));

import { useVoiceStore } from "../stores/voiceStore";
import { voiceService } from "../services/voiceService";
import { setApiSecret } from "../services/backendUrl";
import { STORAGE_KEYS } from "../constants/storage";

interface FakeWakeWs {
  url: string;
  protocols?: string[];
  readyState: number;
  sent: unknown[];
  close: ReturnType<typeof vi.fn>;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

const wsInstances: FakeWakeWs[] = [];

class FakeWebSocket implements FakeWakeWs {
  static OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  close = vi.fn(() => {
    this.readyState = 3;
  });
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    wsInstances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data: unknown): void {
    this.sent.push(data);
  }
}

let collectorStop: ReturnType<typeof vi.fn>;
let collectorOnPcm: ((pcm: Uint8Array) => void) | null;
let trackStop: ReturnType<typeof vi.fn>;

function installGetUserMedia(impl?: () => Promise<MediaStream>): void {
  const fn = vi.fn(
    impl ??
      (async () => {
        trackStop = vi.fn();
        return {
          getTracks: () => [{ stop: trackStop }],
        } as unknown as MediaStream;
      }),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia: fn },
    configurable: true,
  });
}

beforeEach(() => {
  wsInstances.length = 0;
  collectorOnPcm = null;
  collectorStop = vi.fn();
  trackStop = vi.fn();
  localStorage.clear();
  localStorage.setItem(STORAGE_KEYS.authToken, "wake-token");
  setApiSecret("wake-secret");
  vi.stubGlobal("WebSocket", FakeWebSocket);
  collectorMock.startPcmCollector.mockImplementation(
    async (
      _stream: MediaStream,
      options: { onPcm: (pcm: Uint8Array) => void },
    ) => {
      collectorOnPcm = options.onPcm;
      return { stop: collectorStop };
    },
  );
  vi.spyOn(voiceService, "wakeStart").mockResolvedValue({
    success: true,
    listening: true,
    status: "listening",
  });
  vi.spyOn(voiceService, "wakeStop").mockResolvedValue({
    success: true,
    status: "idle",
  });
  vi.spyOn(voiceService, "updateSettings").mockImplementation(
    async (settings) => settings as never,
  );
  useVoiceStore.setState({
    settings: {
      config: { provider: "gemini" },
      wakeWords: [],
      hotkeys: {},
    } as never,
    wakeWordEnabled: false,
    wakeWordListening: false,
    wakeWordTriggered: null,
    wakeWordTriggers: ["hello liri"],
    wakeWsConnected: false,
    error: null,
  });
});

afterEach(() => {
  useVoiceStore.getState().disconnectWakeWordWebSocket();
  setApiSecret("");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#1780 唤醒词前端闭环", () => {
  it("开启：拿到麦克风、连 /wake、持续发送 PCM、调用 wakeStart；收到事件更新状态", async () => {
    installGetUserMedia();
    await useVoiceStore.getState().toggleWakeWord();
    const state = useVoiceStore.getState();
    expect(state.wakeWordEnabled).toBe(true);
    expect(state.wakeWordListening).toBe(true);
    expect(state.wakeWsConnected).toBe(true);
    expect(collectorMock.startPcmCollector).toHaveBeenCalledTimes(1);
    expect(voiceService.wakeStart).toHaveBeenCalledWith(["hello liri"]);
    const ws = wsInstances[0]!;
    expect(ws.url).toContain("/wake");
    expect(ws.protocols).toEqual([
      "liri-auth-wake-secret",
      "liri-session-wake-token",
    ]);

    collectorOnPcm?.(new Uint8Array([1, 2, 3]));
    expect(ws.sent[0]).toBeInstanceOf(Uint8Array);

    ws.onmessage?.({
      data: JSON.stringify({
        type: "wakeword_detected",
        data: { matchedTrigger: "hello liri", remainingText: null },
      }),
    });
    expect(useVoiceStore.getState().wakeWordTriggered).toBe("hello liri");
  });

  it("关闭：停止采集/释放音轨/关闭 WS/调用 wakeStop", async () => {
    installGetUserMedia();
    await useVoiceStore.getState().toggleWakeWord();
    const ws = wsInstances[0]!;
    await useVoiceStore.getState().toggleWakeWord();
    expect(collectorStop).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalled();
    expect(voiceService.wakeStop).toHaveBeenCalled();
    const state = useVoiceStore.getState();
    expect(state.wakeWordEnabled).toBe(false);
    expect(state.wakeWordListening).toBe(false);
    expect(state.wakeWsConnected).toBe(false);
  });

  it("麦克风授权失败：保持关闭并报错，不连 WS、不调用 wakeStart", async () => {
    installGetUserMedia(async () => {
      throw new Error("permission denied");
    });
    await useVoiceStore.getState().toggleWakeWord();
    const state = useVoiceStore.getState();
    expect(state.wakeWordEnabled).toBe(false);
    expect(state.wakeWordListening).toBe(false);
    expect(state.error).toContain("permission denied");
    expect(wsInstances).toHaveLength(0);
    expect(voiceService.wakeStart).not.toHaveBeenCalled();
  });

  it("后端 wakeStart 失败：释放采集/连接并保持关闭", async () => {
    installGetUserMedia();
    vi.spyOn(voiceService, "wakeStart").mockRejectedValueOnce(
      new Error("stt unavailable"),
    );
    await useVoiceStore.getState().toggleWakeWord();
    const state = useVoiceStore.getState();
    expect(state.wakeWordEnabled).toBe(false);
    expect(state.wakeWordListening).toBe(false);
    expect(state.error).toContain("stt unavailable");
    expect(collectorStop).toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalled();
    expect(wsInstances[0]?.close).toHaveBeenCalled();
    expect(voiceService.wakeStop).toHaveBeenCalled();
  });

  it("无麦克风 API：明确报错且保持关闭", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      value: undefined,
      configurable: true,
    });
    await useVoiceStore.getState().toggleWakeWord();
    expect(useVoiceStore.getState().wakeWordEnabled).toBe(false);
    expect(useVoiceStore.getState().error).toContain("麦克风");
  });

  it("setWakeWordTriggers 监听中同步后端触发词", async () => {
    installGetUserMedia();
    await useVoiceStore.getState().toggleWakeWord();
    vi.mocked(voiceService.wakeStart).mockClear();
    await useVoiceStore.getState().setWakeWordTriggers(["new trigger"]);
    expect(voiceService.wakeStart).toHaveBeenCalledWith(["new trigger"]);
  });
});
