import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { nextActiveReadMarker } from "../utils/sessionReadSync";

describe("活跃会话自动已读标记（Issue #1723）", () => {
  it("无会话或流式中不标记；非流式首次标记并触发 markRead", () => {
    expect(
      nextActiveReadMarker(null, {
        sessionId: undefined,
        lastMessageId: "m1",
        isStreaming: false,
      })
    ).toEqual({ marker: null, shouldMarkRead: false });
    expect(
      nextActiveReadMarker("s1:m1", {
        sessionId: "s1",
        lastMessageId: "m1",
        isStreaming: true,
      })
    ).toEqual({ marker: null, shouldMarkRead: false });
    expect(
      nextActiveReadMarker(null, {
        sessionId: "s1",
        lastMessageId: "m1",
        isStreaming: false,
      })
    ).toEqual({ marker: "s1:m1", shouldMarkRead: true });
  });

  it("相同会话且相同 lastMessageId 不重复标记；新消息或流式结束后触发", () => {
    expect(
      nextActiveReadMarker("s1:m1", {
        sessionId: "s1",
        lastMessageId: "m1",
        isStreaming: false,
      })
    ).toEqual({ marker: "s1:m1", shouldMarkRead: false });
    expect(
      nextActiveReadMarker("s1:m1", {
        sessionId: "s1",
        lastMessageId: "m2",
        isStreaming: false,
      })
    ).toEqual({ marker: "s1:m2", shouldMarkRead: true });
    // 流式中 marker 被清空；结束后同消息也触发一次确认已读
    expect(
      nextActiveReadMarker(null, {
        sessionId: "s1",
        lastMessageId: "m2",
        isStreaming: false,
      })
    ).toEqual({ marker: "s1:m2", shouldMarkRead: true });
  });

  it("Issue #1738 临时会话不触发自动已读；切回普通会话仍触发", () => {
    expect(
      nextActiveReadMarker(null, {
        sessionId: "tmp-1",
        lastMessageId: "m1",
        isStreaming: false,
        isTemporary: true,
      })
    ).toEqual({ marker: null, shouldMarkRead: false });
    expect(
      nextActiveReadMarker("tmp-1:m1", {
        sessionId: "s1",
        lastMessageId: "m2",
        isStreaming: false,
        isTemporary: false,
      })
    ).toEqual({ marker: "s1:m2", shouldMarkRead: true });
  });

  it("Issue #1750 切换中（isSwitching）不触发自动已读；切换结束后再触发一次", () => {
    expect(
      nextActiveReadMarker(null, {
        sessionId: "s2",
        lastMessageId: "m1",
        isStreaming: false,
        isSwitching: true,
      })
    ).toEqual({ marker: null, shouldMarkRead: false });
    expect(
      nextActiveReadMarker(null, {
        sessionId: "s2",
        lastMessageId: "m2",
        isStreaming: false,
        isSwitching: false,
      })
    ).toEqual({ marker: "s2:m2", shouldMarkRead: true });
  });

  it("侧栏接线：订阅最后消息 id 并在变化时调用 markRead(activeSessionId)", () => {
    const src = readFileSync(
      resolve(
        process.cwd(),
        "src/components/ChatArea/SessionHistorySidebar.tsx"
      ),
      "utf8"
    );
    expect(src).toContain("nextActiveReadMarker(");
    expect(src).toContain("currentTempSession?.id === activeSessionId");
    expect(src).toContain("isTemporary");
    expect(src).toContain("isSwitching: switching");
    expect(src).toContain("sessionService.markRead(activeSessionId)");
    expect(src).not.toContain("markReadOnSwitch");
  });
});
