import { describe, expect, it } from "vitest";
import {
  selectIsSessionSending,
  selectIsSessionStreaming,
  selectSessionMessageQueue,
} from "../sessionScopedState";

describe("会话级运行态选择器（P4）", () => {
  it("消息队列按当前会话过滤（无 sessionId 的历史项保留）", () => {
    const queue = [
      { content: "a", sessionId: "s-a" },
      { content: "b", sessionId: "s-b" },
      { content: "legacy" },
    ];
    expect(selectSessionMessageQueue(queue, "s-a")).toEqual([
      { content: "a", sessionId: "s-a" },
      { content: "legacy" },
    ]);
    expect(selectSessionMessageQueue(queue, "s-c")).toEqual([
      { content: "legacy" },
    ]);
    // 无当前会话时保持原列表（兼容旧单会话语义）
    expect(selectSessionMessageQueue(queue, null)).toEqual(queue);
  });

  it("isStreaming/isSending 按 sid 判断，不被后台其他会话干扰", () => {
    const controller = {};
    const state = {
      isSending: true,
      isStreaming: true,
      streamControllers: { "s-a": controller },
      pausedStreams: {},
      activeStreamSessionId: "s-a",
    };
    expect(selectIsSessionStreaming(state, "s-a")).toBe(true);
    expect(selectIsSessionSending(state, "s-a")).toBe(true);
    // 当前会话 B 无流：不继承 A 的全局运行态
    expect(selectIsSessionStreaming(state, "s-b")).toBe(false);
    expect(selectIsSessionSending(state, "s-b")).toBe(false);
    // 挂起流不计入 streaming
    expect(
      selectIsSessionStreaming(
        { ...state, pausedStreams: { "s-b": { since: 1, phase: "waiting" } } },
        "s-b",
      ),
    ).toBe(false);
  });

  it("无 sid 时按 messages[0].session_id 推断，再回退全局字段", () => {
    const state = {
      isSending: true,
      isStreaming: false,
      streamControllers: { "s-other": {} },
      pausedStreams: {},
      activeStreamSessionId: null,
      messages: [{ session_id: "s-infer" }],
    };
    expect(selectIsSessionStreaming(state, null)).toBe(false);
    expect(selectIsSessionSending(state, null)).toBe(false);
    expect(
      selectIsSessionStreaming(
        { ...state, activeStreamSessionId: "s-infer" },
        null,
      ),
    ).toBe(false);
    expect(
      selectIsSessionSending(
        { ...state, activeStreamSessionId: "s-infer" },
        null,
      ),
    ).toBe(true);
    expect(selectIsSessionStreaming({ ...state, messages: [] }, null)).toBe(
      false,
    );
    // 兼容未记录 controller/active 的旧夹具：回退全局字段
    expect(
      selectIsSessionStreaming(
        {
          isStreaming: true,
          streamControllers: {},
          activeStreamSessionId: null,
        },
        "s-infer",
      ),
    ).toBe(true);
  });
});
