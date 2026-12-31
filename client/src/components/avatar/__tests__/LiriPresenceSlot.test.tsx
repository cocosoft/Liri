import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Message, MessageBlock, Session } from "../../../types";
import { useSessionStore } from "../../../stores/sessionStore";
import { useChatStore } from "../../../stores/chat";
import { usePendingApprovalsStore } from "../../../stores/pendingApprovalsStore";
import { useVoiceStore } from "../../../stores/voiceStore";
import { useBackendStore } from "../../../stores/backendStore";
import {
  AVATAR_PREFERENCE_STORAGE_KEY,
  useAvatarPreferencesStore,
} from "../../../stores/avatarPreferencesStore";
import { LiriPresenceSlot } from "../LiriPresenceSlot";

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

beforeEach(() => {
  localStorage.clear();
  useAvatarPreferencesStore.setState({
    enabled: false,
    collapsed: false,
    skin: "liri",
  });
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LiriPresenceSlot", () => {
  it("默认关闭：不渲染 Avatar，也不额外请求运行态", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { container } = render(<LiriPresenceSlot runtime={ACTIVE_RUNTIME} />);
    await act(async () => {});
    expect(container.querySelector("[data-avatar-state]")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("开启后渲染外部运行态；关闭后卸载展示层且不自行轮询", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { container } = render(
      <LiriPresenceSlot runtime={{ sessionStatus: "active", waiting: true }} />,
    );
    expect(container.querySelector("[data-avatar-state]")).toBeNull();

    await act(async () => {
      useAvatarPreferencesStore.getState().setEnabled(true);
    });
    await act(async () => {});
    expect(
      container.querySelector('[data-avatar-state="waiting_external"]'),
    ).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      useAvatarPreferencesStore.getState().setEnabled(false);
    });
    expect(container.querySelector("[data-avatar-state]")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("关闭按钮隐藏 Avatar 并持久化开关；折叠按钮持久化折叠态", () => {
    useAvatarPreferencesStore.setState({ enabled: true, collapsed: false });
    render(<LiriPresenceSlot runtime={ACTIVE_RUNTIME} />);

    fireEvent.click(screen.getByRole("button", { name: "折叠虚拟形象" }));
    expect(useAvatarPreferencesStore.getState().collapsed).toBe(true);
    expect(
      JSON.parse(localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ enabled: true, collapsed: true });
    expect(
      document
        .querySelector("[data-avatar-state]")
        ?.getAttribute("data-collapsed"),
    ).toBe("true");
    expect(screen.getByRole("button", { name: "展开虚拟形象" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "隐藏虚拟形象" }));
    expect(useAvatarPreferencesStore.getState().enabled).toBe(false);
    expect(
      JSON.parse(localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}"),
    ).toMatchObject({ enabled: false });
    expect(document.querySelector("[data-avatar-state]")).toBeNull();
  });

  it("切换会话后状态不串扰", async () => {
    useAvatarPreferencesStore.setState({ enabled: true, collapsed: false });
    useChatStore.setState({
      messages: [runningToolMessage("s1")],
      ...streamingFor("s1"),
    });

    const { container } = render(<LiriPresenceSlot runtime={ACTIVE_RUNTIME} />);
    await act(async () => {});
    expect(
      container.querySelector('[data-avatar-state="tool_running"]'),
    ).not.toBeNull();

    await act(async () => {
      useSessionStore.setState({ currentSession: makeSession("s2") });
    });
    await act(async () => {});
    expect(
      container.querySelector('[data-avatar-state="idle"]'),
    ).not.toBeNull();
  });

  it("按皮肤偏好渲染 Buddy 视觉皮肤，关闭/状态不受影响", async () => {
    useAvatarPreferencesStore.setState({
      enabled: true,
      collapsed: false,
      skin: "buddy",
    });
    render(<LiriPresenceSlot runtime={ACTIVE_RUNTIME} />);
    await act(async () => {});
    expect(document.querySelector('[data-avatar-state="idle"]')).not.toBeNull();
    expect(document.querySelector('[data-buddy-skin="true"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "隐藏虚拟形象" }));
    expect(useAvatarPreferencesStore.getState().enabled).toBe(false);
    expect(document.querySelector("[data-avatar-state]")).toBeNull();
  });

  it("错误态透传短错误码与重试入口", async () => {
    useAvatarPreferencesStore.setState({
      enabled: true,
      collapsed: false,
      skin: "liri",
    });
    useChatStore.setState({
      error: "boom",
      errorCode: "BACKEND_UNREACHABLE",
    });
    const onRetry = vi.fn();
    render(<LiriPresenceSlot runtime={ACTIVE_RUNTIME} onRetry={onRetry} />);
    await act(async () => {});
    expect(
      document.querySelector('[data-avatar-error-code="BACKEND_UNREACHABLE"]'),
    ).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
