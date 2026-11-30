/**
 * U-06-2（2026-10-19）：排队模式下，输入框路径不得 abort 当前流。
 *
 * 回归点：`streamMessageImpl` 原先无条件 `prevController.abort()`，而 `ChatInput`
 * 走的就是 `streamMessage` ⇒ “消息排队”开关实际被绕过（新消息打断旧流）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamMessageImpl } from "../chat-message-stream";
import { useFeatureFlagStore } from "@/stores/featureFlags";

/**
 * INV-EC-C1（S2-a）：运行态以**服务端**为准。
 * 客户端 `isStreaming` 可能滞后（SSE 断链 / 多端 / 重启），此时不能直接发新流，
 * 否则后端以「新流顶替」中止在飞工具。
 */
const serverRuntime = vi.hoisted(() => ({ streaming: false }));
vi.mock("@/services/sessionService", () => ({
  getSessionRuntimeStatus: vi.fn(async () => ({
    streaming: serverRuntime.streaming,
  })),
}));

let prevFlags = useFeatureFlagStore.getState().flags;

beforeEach(() => {
  prevFlags = useFeatureFlagStore.getState().flags;
  useFeatureFlagStore.setState({
    flags: { ...prevFlags, message_queue: true },
  });
});

afterEach(() => {
  useFeatureFlagStore.setState({ flags: prevFlags });
});

function harness() {
  const abort = vi.fn();
  let state: Record<string, unknown> = {
    messages: [{ id: "m1", session_id: "s1", role: "user", content: "hi" }],
    pausedStreams: {},
    streamControllers: { s1: { abort } },
    editTarget: null,
    messageQueue: [],
    isStreaming: true,
    enqueueMessage: (content: string, sessionId?: string) => {
      state = {
        ...state,
        messageQueue: [
          ...((state.messageQueue as unknown[]) ?? []),
          { content, sessionId },
        ],
      };
    },
  };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  const get = () => state;
  return { set, get, abort };
}

describe("streamMessageImpl — 排队模式（U-06-2）", () => {
  it("本会话流式中且排队开启 ⇒ 入队并提前返回，不 abort 旧流", async () => {
    const h = harness();

    await streamMessageImpl(h.set as never, h.get as never, "next", "s1");

    expect(h.abort).not.toHaveBeenCalled();
    expect(h.get().messageQueue).toEqual([
      { content: "next", sessionId: "s1" },
    ]);
  });
});

describe("streamMessageImpl — 服务端仍在执行（INV-EC-C1）", () => {
  beforeEach(() => {
    serverRuntime.streaming = true;
  });

  afterEach(() => {
    serverRuntime.streaming = false;
  });

  it("客户端误判空闲但服务端仍在执行 ⇒ 入队、不发起新流、不 abort", async () => {
    // 无本地 controller（模拟 isStreaming 滞后），但服务端仍在执行
    let state: Record<string, unknown> = {
      messages: [{ id: "m1", session_id: "s1", role: "user", content: "hi" }],
      pausedStreams: {},
      streamControllers: {},
      editTarget: null,
      messageQueue: [],
      isStreaming: false,
      enqueueMessage: (content: string, sessionId?: string) => {
        state = {
          ...state,
          messageQueue: [
            ...((state.messageQueue as unknown[]) ?? []),
            { content, sessionId },
          ],
        };
      },
    };
    const set = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const get = () => state;

    await streamMessageImpl(set as never, get as never, "next", "s1");

    expect(get().messageQueue).toEqual([{ content: "next", sessionId: "s1" }]);
    // 不发起新流：用户消息没有被追加（提前返回，未走到 createUserMessage 分支）
    expect((get().messages as unknown[]).length).toBe(1);
  });
});
