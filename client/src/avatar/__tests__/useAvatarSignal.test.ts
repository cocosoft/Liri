import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { Message, MessageBlock, Session } from "../../types";
import { useSessionStore } from "../../stores/sessionStore";
import { useChatStore } from "../../stores/chat";
import { usePendingApprovalsStore } from "../../stores/pendingApprovalsStore";
import { useVoiceStore } from "../../stores/voiceStore";
import { useBackendStore } from "../../stores/backendStore";
import { useAvatarSignal } from "../useAvatarSignal";

const ACTIVE_RUNTIME = {
  sessionStatus: "active",
  remoteStreaming: false,
  waiting: false,
} as const;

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

function runningToolMessage(sessionId: string): Message {
  const block: MessageBlock = {
    id: `block-${sessionId}`,
    type: "tool_call",
    content: "",
    toolCall: {
      id: `tool-${sessionId}`,
      name: "bash",
      arguments: {},
      status: "running",
    },
  };
  return {
    id: `msg-${sessionId}`,
    role: "assistant",
    content: "",
    timestamp: 1,
    session_id: sessionId,
    blocks: [block],
  } as Message;
}

function streamingFor(sessionId: string) {
  return {
    isStreaming: true,
    streamControllers: { [sessionId]: new AbortController() },
    activeStreamSessionId: sessionId,
  };
}

function resetStores(): void {
  useSessionStore.setState({
    currentSession: null,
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
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useAvatarSignal — 只读信号派生", () => {
  it("从权威 store 派生状态并遵循优先级，且不修改原始 store", async () => {
    useSessionStore.setState({ currentSession: makeSession("s1") });
    const messages = [runningToolMessage("s1")];
    useChatStore.setState({ messages, ...streamingFor("s1") });
    useVoiceStore.setState({ isRecording: true });

    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});

    expect(result.current.state).toBe("listening");
    expect(result.current.signal.voiceListening).toBe(true);
    expect(result.current.signal.toolRunning).toBe(true);
    expect(useChatStore.getState().messages).toBe(messages);
    expect(useVoiceStore.getState().isRecording).toBe(true);

    await act(async () => {
      useVoiceStore.setState({ isRecording: false });
    });
    expect(result.current.state).toBe("tool_running");

    await act(async () => {
      useVoiceStore.setState({ isPlaying: true });
    });
    expect(result.current.state).toBe("speaking");

    await act(async () => {
      usePendingApprovalsStore.setState({
        items: [
          {
            id: "ib1",
            title: "SECRET_APPROVAL_TITLE",
            message: "SECRET_APPROVAL_BODY",
            sessionId: "s1",
          },
        ],
        total: 1,
      });
    });
    expect(result.current.state).toBe("awaiting_approval");
    expect(JSON.stringify(result.current.signal)).not.toContain("SECRET_");

    await act(async () => {
      useChatStore.setState({ error: "network_error" });
    });
    expect(result.current.state).toBe("error");

    await act(async () => {
      useBackendStore.setState({ status: { running: false, port: null } });
    });
    expect(result.current.state).toBe("offline");
  });

  it("切换会话后只消费当前会话的工具与审批信号", async () => {
    useSessionStore.setState({ currentSession: makeSession("s1") });
    useChatStore.setState({
      messages: [
        runningToolMessage("s1"),
        {
          id: "msg-s2",
          role: "assistant",
          content: "",
          timestamp: 1,
          session_id: "s2",
          blocks: [],
        } as Message,
      ],
      ...streamingFor("s1"),
    });
    usePendingApprovalsStore.setState({
      items: [{ id: "ib2", title: "approval", sessionId: "s2" }],
      total: 1,
    });

    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});
    expect(result.current.state).toBe("tool_running");

    await act(async () => {
      useSessionStore.setState({ currentSession: makeSession("s2") });
    });
    await act(async () => {});
    expect(result.current.state).toBe("awaiting_approval");

    await act(async () => {
      usePendingApprovalsStore.setState({ items: [], total: 0 });
    });
    expect(result.current.state).toBe("idle");
  });

  it("流已结束的残留 running 工具不滞留为 tool_running；真实流式才显示", async () => {
    useSessionStore.setState({ currentSession: makeSession("s1") });
    useChatStore.setState({ messages: [runningToolMessage("s1")] });

    const { result } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});
    expect(result.current.signal.toolRunning).toBe(false);
    expect(result.current.state).toBe("idle");

    await act(async () => {
      useChatStore.setState(streamingFor("s1"));
    });
    expect(result.current.signal.toolRunning).toBe(true);
    expect(result.current.state).toBe("tool_running");
  });

  it("以外部 runtime 为唯一运行态来源，不自行请求 /streaming 轮询", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    useSessionStore.setState({ currentSession: makeSession("s1") });

    const { result, unmount } = renderHook(() =>
      useAvatarSignal("s1", {
        sessionStatus: "paused",
        remoteStreaming: false,
        waiting: true,
      }),
    );
    await act(async () => {});

    expect(result.current.state).toBe("paused");
    expect(result.current.signal.waitingExternal).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    unmount();
  });
});
