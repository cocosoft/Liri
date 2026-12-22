// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 前端会话状态同源派生（P3-2，2026-12-21）
 */

import { describe, expect, it } from "vitest";
import { deriveSessionViewState } from "../stores/chat/deriveSessionViewState";

describe("deriveSessionViewState", () => {
  it("运行中（流式/后端 running）⇒ running + 可停止", () => {
    expect(deriveSessionViewState({ streaming: true })).toMatchObject({
      phase: "running",
      action: "stop",
      labelKey: "session.status.running",
    });
    expect(deriveSessionViewState({ sessionStatus: "running" })).toMatchObject({
      phase: "running",
      action: "stop",
    });
  });

  it("等待审批/挂起 ⇒ waiting_approval + 批准动作", () => {
    expect(deriveSessionViewState({ awaitingApproval: true })).toMatchObject({
      phase: "waiting_approval",
      action: "approve",
    });
    expect(
      deriveSessionViewState({ suspension: { phase: "suspended" } }),
    ).toMatchObject({
      phase: "waiting_approval",
      action: "approve",
      reasonCode: "suspended",
    });
  });

  it("暂停 ⇒ paused + 继续动作", () => {
    expect(
      deriveSessionViewState({ suspension: { phase: "paused" } }),
    ).toMatchObject({
      phase: "paused",
      action: "continue",
      reasonCode: "paused",
    });
  });

  it("异常 ⇒ error + 重试动作并携带 reasonCode", () => {
    expect(
      deriveSessionViewState({
        lastError: { code: "SESSION_INVARIANT_VIOLATION" },
      }),
    ).toMatchObject({
      phase: "error",
      action: "retry",
      reasonCode: "SESSION_INVARIANT_VIOLATION",
    });
  });

  it("后台压缩运行中不得误显示空闲", () => {
    expect(
      deriveSessionViewState({
        sessionStatus: "idle",
        backgroundActivity: { kind: "compaction", running: true },
      }),
    ).toMatchObject({ phase: "running", action: "stop" });
  });

  it("后端 requires_action/paused/error 即使无本地标志也能正确派生", () => {
    expect(
      deriveSessionViewState({ sessionStatus: "requires_action" }),
    ).toMatchObject({
      phase: "waiting_approval",
      action: "approve",
      labelKey: "session.status.waitingApproval",
    });
    expect(deriveSessionViewState({ sessionStatus: "paused" })).toMatchObject({
      phase: "paused",
      action: "continue",
      labelKey: "session.status.paused",
    });
    expect(deriveSessionViewState({ sessionStatus: "error" })).toMatchObject({
      phase: "error",
      action: "retry",
      labelKey: "session.status.error",
    });
  });

  it("后端状态带首尾空白仍能正确归一化", () => {
    expect(
      deriveSessionViewState({ sessionStatus: "  requires_action  " }),
    ).toMatchObject({ phase: "waiting_approval", action: "approve" });
    expect(
      deriveSessionViewState({ sessionStatus: " running " }),
    ).toMatchObject({ phase: "running", action: "stop" });
    expect(
      deriveSessionViewState({ suspension: { phase: "  paused  " } }),
    ).toMatchObject({ phase: "paused", action: "continue" });
  });

  it("空闲 ⇒ idle + 无动作", () => {
    expect(deriveSessionViewState({})).toEqual({
      phase: "idle",
      action: "none",
      labelKey: "session.status.idle",
    });
  });
});
