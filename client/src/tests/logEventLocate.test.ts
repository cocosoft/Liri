import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildLogEventsFromEvents,
  logEventMessageId,
} from "../utils/sessionLog";
import type { LiriEvent } from "../types";

function ev(seq: number, type: string, data: Record<string, unknown>): LiriEvent {
  return {
    seq,
    type,
    time: 1700000000000 + seq,
    sessionId: "s1",
    data,
  } as LiriEvent;
}

describe("ChatInspector 日志行定位消息与用户消息（Issue #1658 / #1705）", () => {
  const events = [
    ev(0, "user/message", { content: "hello user", messageId: "m0" }),
    ev(1, "assistant/thinking", { content: "think", messageId: "m1" }),
    ev(2, "assistant/text", { content: "answer", messageId: "m1" }),
    ev(3, "assistant/tool_call", {
      toolCallId: "t1",
      name: "bash",
      args: { command: "echo hi" },
      messageId: "m2",
    }),
    ev(4, "tool/result", { toolCallId: "t1", result: "ok" }),
    ev(5, "assistant/status", { content: "status", messageId: "m3" }),
  ];

  it("buildLogEventsFromEvents 保留 messageId，工具卡可回退 record.messageId", () => {
    const logs = buildLogEventsFromEvents(events);
    const userLog = logs.find((l) => l.kind === "user");
    expect(userLog).toMatchObject({
      rawType: "user/message",
      messageId: "m0",
      content: "hello user",
    });
    expect(logEventMessageId(userLog!)).toBe("m0");
    expect(logs.find((l) => l.kind === "thinking")?.messageId).toBe("m1");
    expect(logs.find((l) => l.kind === "text")?.messageId).toBe("m1");
    expect(logs.find((l) => l.kind === "tool")?.messageId).toBe("m2");
    expect(logs.find((l) => l.kind === "system")?.messageId).toBe("m3");

    expect(
      logEventMessageId({
        key: "k",
        kind: "tool",
        time: 1,
        title: "t",
        rawType: "tool/result",
        record: {
          id: "t",
          name: "bash",
          arguments: {},
          status: "completed",
          messageId: "m2",
        },
      } as never)
    ).toBe("m2");
  });

  it("Issue #1785 LogTab 定位前检查已加载消息，未加载时 toast 提示", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatInspector/LogTab.tsx"),
      "utf8"
    );
    expect(src).toContain("useChatStore.getState().messages");
    expect(src).toContain("toastError");
    expect(src).toContain('t("chatInspector.locateMessageNotLoaded")');
  });

  it("LogTab 接线：使用 logEventMessageId 并写入 highlightedRoundId，包含用户过滤器", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatInspector/LogTab.tsx"),
      "utf8"
    );
    expect(src).toContain("logEventMessageId(");
    expect(src).toContain("setHighlightedRoundId(");
    expect(src).toContain('chatInspector.locateMessage');
    expect(src).toContain('chatInspector.filterUser');
    expect(src).toContain('case "user"');
  });
});
