import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Message, MessageBlock, Session } from "../../types";
import { useSessionStore } from "../../stores/sessionStore";
import { useChatStore } from "../../stores/chat";
import { usePendingApprovalsStore } from "../../stores/pendingApprovalsStore";
import { useVoiceStore } from "../../stores/voiceStore";
import { useBackendStore } from "../../stores/backendStore";
import { useAvatarSignal } from "../useAvatarSignal";

const ACTIVE_RUNTIME = { sessionStatus: "active" } as const;

interface FakeAudioInstance {
  src: string;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play: ReturnType<typeof vi.fn>;
  pause: ReturnType<typeof vi.fn>;
}

const audioInstances: FakeAudioInstance[] = [];

class FakeAudio implements FakeAudioInstance {
  src: string;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  constructor(src?: string) {
    this.src = src ?? "";
    audioInstances.push(this);
  }
}

function makeSession(id: string): Session {
  return {
    id,
    title: id,
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    messageCount: 0,
    roundCount: 0,
  };
}

function streamingFor(sessionId: string) {
  return {
    isStreaming: true,
    streamControllers: { [sessionId]: new AbortController() },
    activeStreamSessionId: sessionId,
  };
}

function collectSources(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectSources(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

beforeEach(() => {
  audioInstances.length = 0;
  vi.stubGlobal("Audio", FakeAudio as unknown as typeof Audio);
  useSessionStore.setState({
    currentSession: makeSession("s1"),
    sessions: [],
  });
  useChatStore.setState({
    messages: [],
    error: null,
    errorCode: null,
    isStreaming: false,
    streamControllers: {},
    activeStreamSessionId: null,
    pausedStreams: {},
    runtimeProbeNonce: 0,
  });
  usePendingApprovalsStore.setState({
    items: [],
    total: 0,
    loading: false,
    loadFailed: false,
  });
  useVoiceStore.setState({
    isRecording: false,
    wakeWordListening: false,
    isPlaying: false,
    audioLevel: 0,
    error: null,
  });
  useBackendStore.setState({
    status: { running: true, port: null },
    error: null,
  });
});

afterEach(() => {
  useVoiceStore.getState().stopPlayback();
  useVoiceStore.setState({ isPlaying: false, error: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useAvatarSignal — 眼/耳/口真实信号", () => {
  it("录音/唤醒监听 true ⇒ listening；stop/失败回落 idle", async () => {
    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});

    await act(async () => {
      useVoiceStore.setState({ isRecording: true });
    });
    expect(result.current.state).toBe("listening");

    await act(async () => {
      useVoiceStore.setState({ isRecording: false });
    });
    expect(result.current.state).toBe("idle");

    await act(async () => {
      useVoiceStore.setState({ wakeWordListening: true });
    });
    expect(result.current.state).toBe("listening");

    await act(async () => {
      useVoiceStore.setState({
        wakeWordListening: false,
        wakeWordEnabled: false,
      });
    });
    expect(result.current.state).toBe("idle");
  });

  it("TTS 播放开始 ⇒ speaking；结束/错误/停止立即回落", async () => {
    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});

    await act(async () => {
      await useVoiceStore.getState().playResponse("data:audio/mpeg;base64,AAA");
    });
    expect(result.current.state).toBe("speaking");
    expect(audioInstances).toHaveLength(1);

    act(() => {
      audioInstances[0]!.onended?.();
    });
    expect(result.current.state).toBe("idle");

    await act(async () => {
      await useVoiceStore.getState().playResponse("data:audio/mpeg;base64,BBB");
    });
    expect(result.current.state).toBe("speaking");

    act(() => {
      audioInstances[1]!.onerror?.();
    });
    expect(result.current.state).toBe("idle");

    await act(async () => {
      await useVoiceStore.getState().playResponse("data:audio/mpeg;base64,CCC");
    });
    expect(result.current.state).toBe("speaking");

    act(() => {
      useVoiceStore.getState().stopPlayback();
    });
    expect(result.current.state).toBe("idle");
  });

  it("实时视觉回合 ⇒ visionFocused；回合结束/普通新消息回落", async () => {
    const userWithImage: Message = {
      id: "u1",
      role: "user",
      content: "look",
      timestamp: 1,
      session_id: "s1",
      attachedImages: [
        { path: "C:/x.png", url: "http://x", filename: "x.png", size: 1 },
      ],
    };
    useChatStore.setState({ messages: [userWithImage] });
    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});
    expect(result.current.signal.visionFocused).toBe(false);
    expect(result.current.state).toBe("idle");

    await act(async () => {
      useChatStore.setState({ ...streamingFor("s1") });
    });
    expect(result.current.signal.visionFocused).toBe(true);
    expect(result.current.state).toBe("thinking");

    const runningVisionBlock: MessageBlock = {
      id: "b1",
      type: "tool_call",
      content: "",
      toolCall: {
        id: "t1",
        name: "image_analysis",
        arguments: {},
        status: "running",
      },
    };
    await act(async () => {
      useChatStore.setState({
        messages: [
          userWithImage,
          {
            id: "a1",
            role: "assistant",
            content: "",
            timestamp: 2,
            session_id: "s1",
            blocks: [runningVisionBlock],
          } as Message,
        ],
        ...streamingFor("s1"),
      });
    });
    expect(result.current.signal.visionFocused).toBe(true);
    expect(result.current.state).toBe("tool_running");

    await act(async () => {
      useChatStore.setState({
        messages: [
          {
            id: "a2",
            role: "assistant",
            content: "done",
            timestamp: 3,
            session_id: "s1",
            blocks: [],
          } as Message,
        ],
        isStreaming: false,
        streamControllers: {},
        activeStreamSessionId: null,
      });
    });
    expect(result.current.signal.visionFocused).toBe(false);
    expect(result.current.state).toBe("idle");
  });

  it("错误信号只携带短错误码，不泄露错误正文/路径", async () => {
    useChatStore.setState({
      error: "SECRET_PROMPT /secret/path/to/file.ts",
      errorCode: "BACKEND_UNREACHABLE",
    });
    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});
    expect(result.current.state).toBe("error");
    expect(result.current.signal.error).toBe("BACKEND_UNREACHABLE");
    expect(JSON.stringify(result.current.signal)).not.toContain(
      "SECRET_PROMPT",
    );

    await act(async () => {
      useChatStore.setState({ error: "plain failure", errorCode: null });
    });
    expect(result.current.signal.error).toBe("error");
  });

  it("不自动申请麦克风/摄像头，Avatar 源码无媒体采集调用", async () => {
    const getUserMedia = vi.fn();
    const originalMediaDevices = navigator.mediaDevices;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    });
    try {
      const { result, unmount } = renderHook(() =>
        useAvatarSignal(undefined, ACTIVE_RUNTIME),
      );
      await act(async () => {});
      await act(async () => {
        useVoiceStore.setState({ isRecording: true });
      });
      expect(result.current.state).toBe("listening");
      await act(async () => {
        useVoiceStore.setState({ isRecording: false, isPlaying: true });
      });
      expect(result.current.state).toBe("speaking");
      expect(getUserMedia).not.toHaveBeenCalled();
      await act(async () => {
        useVoiceStore.setState({ isPlaying: false });
      });
      unmount();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: originalMediaDevices,
      });
    }

    const sources = [
      ...collectSources(resolve(__dirname, "..")),
      ...collectSources(resolve(__dirname, "../../components/avatar")),
    ];
    const joined = sources
      .map((file) => readFileSync(file, "utf-8"))
      .join("\n");
    expect(joined).not.toMatch(
      /getUserMedia|navigator\.mediaDevices|new AudioContext|new Audio\(|new WebSocket|new EventSource/,
    );
  });
});
