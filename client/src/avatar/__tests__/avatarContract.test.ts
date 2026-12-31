import { describe, expect, it } from "vitest";
import {
  AVATAR_STATE_PRIORITY,
  deriveAvatarState,
  type AvatarSignal,
} from "../avatarContract";

describe("avatarContract — 状态契约", () => {
  it("优先级常量列出完整状态序列（从高到低）", () => {
    expect(AVATAR_STATE_PRIORITY).toEqual([
      "offline",
      "error",
      "awaiting_approval",
      "waiting_external",
      "speaking",
      "listening",
      "tool_running",
      "thinking",
      "paused",
      "idle",
    ]);
  });

  it("每个状态都有独立真值映射", () => {
    const cases: Array<[AvatarSignal, string]> = [
      [{ connected: false }, "offline"],
      [{ error: "network_error" }, "error"],
      [{ sessionStatus: "error" }, "error"],
      [{ pendingApproval: true }, "awaiting_approval"],
      [{ sessionStatus: "requires_action" }, "awaiting_approval"],
      [{ waitingExternal: true }, "waiting_external"],
      [{ ttsSpeaking: true }, "speaking"],
      [{ voiceListening: true }, "listening"],
      [{ toolRunning: true }, "tool_running"],
      [{ streaming: true }, "thinking"],
      [{ sessionStatus: "paused" }, "paused"],
      [{}, "idle"],
      [{ sessionStatus: "idle" }, "idle"],
    ];
    for (const [signal, expected] of cases) {
      expect(deriveAvatarState(signal)).toBe(expected);
    }
  });

  it("持久化 active/running 是正常静止态，不伪造 thinking", () => {
    expect(deriveAvatarState({ sessionStatus: "active" })).toBe("idle");
    expect(deriveAvatarState({ sessionStatus: "running" })).toBe("idle");
    expect(
      deriveAvatarState({ sessionStatus: "active", streaming: true }),
    ).toBe("thinking");
  });

  it("高优先级状态压过低优先级状态", () => {
    expect(
      deriveAvatarState({
        connected: false,
        error: "offline",
        pendingApproval: true,
        ttsSpeaking: true,
      }),
    ).toBe("offline");

    expect(
      deriveAvatarState({
        error: "boom",
        pendingApproval: true,
        ttsSpeaking: true,
      }),
    ).toBe("error");

    expect(
      deriveAvatarState({
        pendingApproval: true,
        waitingExternal: true,
        ttsSpeaking: true,
      }),
    ).toBe("awaiting_approval");

    expect(
      deriveAvatarState({
        waitingExternal: true,
        ttsSpeaking: true,
        voiceListening: true,
      }),
    ).toBe("waiting_external");

    expect(
      deriveAvatarState({
        ttsSpeaking: true,
        voiceListening: true,
        toolRunning: true,
      }),
    ).toBe("speaking");

    expect(
      deriveAvatarState({
        voiceListening: true,
        toolRunning: true,
        streaming: true,
      }),
    ).toBe("listening");

    expect(
      deriveAvatarState({
        toolRunning: true,
        streaming: true,
      }),
    ).toBe("tool_running");
  });

  it("paused 压过 streaming/toolRunning 的假运行态（#2727）", () => {
    expect(
      deriveAvatarState({
        sessionStatus: "paused",
        streaming: true,
        toolRunning: true,
      }),
    ).toBe("paused");
  });

  it("connected 仅显式为 false 时才判离线", () => {
    expect(deriveAvatarState({ connected: true })).toBe("idle");
    expect(deriveAvatarState({})).toBe("idle");
  });

  it("未知/缺省字段安全回落 idle 且不抛错", () => {
    expect(() =>
      deriveAvatarState({ sessionStatus: "some_future_state" }),
    ).not.toThrow();
    expect(deriveAvatarState({ sessionStatus: "some_future_state" })).toBe(
      "idle",
    );
    expect(deriveAvatarState({ error: "" })).toBe("idle");
    expect(deriveAvatarState({ error: null })).toBe("idle");
  });
});
