import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const conn = vi.hoisted(() => {
  let state = "connected";
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setState: (next: string) => {
      state = next;
      for (const listener of [...listeners]) listener();
    },
    listenerCount: () => listeners.size,
    onBackendUp: () => () => {},
    onBackendDown: () => () => {},
    start: () => {},
    stop: () => {},
  };
});

vi.mock("../../services/connectionMonitor", () => ({
  ConnectionState: {
    CONNECTED: "connected",
    DISCONNECTED: "disconnected",
    RECONNECTING: "reconnecting",
    OFFLINE: "offline",
  },
  connectionMonitor: conn,
  isAllowedConnectionTransition: () => true,
}));

import type { Session } from "../../types";
import { useSessionStore } from "../../stores/sessionStore";
import { useChatStore } from "../../stores/chat";
import { usePendingApprovalsStore } from "../../stores/pendingApprovalsStore";
import { useVoiceStore } from "../../stores/voiceStore";
import { useBackendStore } from "../../stores/backendStore";
import { useAvatarSignal } from "../useAvatarSignal";

const ACTIVE_RUNTIME = { sessionStatus: "active" } as const;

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

beforeEach(() => {
  conn.setState("connected");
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

describe("Avatar 连接态响应", () => {
  it("connectionMonitor 断连/恢复实时驱动 offline/idle，并在卸载时退订", async () => {
    const { result, unmount } = renderHook(() =>
      useAvatarSignal(undefined, ACTIVE_RUNTIME),
    );
    await act(async () => {});
    expect(result.current.state).toBe("idle");
    expect(conn.listenerCount()).toBeGreaterThan(0);

    await act(async () => {
      conn.setState("disconnected");
    });
    expect(result.current.state).toBe("offline");

    await act(async () => {
      conn.setState("connected");
    });
    expect(result.current.state).toBe("idle");

    unmount();
    expect(conn.listenerCount()).toBe(0);
  });
});
