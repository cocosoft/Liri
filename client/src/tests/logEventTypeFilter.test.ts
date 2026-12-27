import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildLogEventsFromEvents,
  filterLogEventsByType,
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

describe("LogEvent 原始类型筛选（DSH session-inspector 对标）", () => {
  const events = [
    ev(1, "assistant/thinking", { content: "think", messageId: "m1" }),
    ev(2, "assistant/text", { content: "hello", messageId: "m1" }),
    ev(3, "assistant/tool_call", {
      toolCallId: "t1",
      name: "bash",
      args: { command: "echo hi" },
    }),
    ev(4, "tool/result", { toolCallId: "t1", result: "ok" }),
    ev(5, "assistant/status", { content: "status" }),
  ];

  it("buildLogEventsFromEvents 保留原始事件 type", () => {
    const logs = buildLogEventsFromEvents(events);
    expect(logs.some((l) => l.rawType === "assistant/thinking")).toBe(true);
    expect(logs.some((l) => l.rawType === "assistant/text")).toBe(true);
    // 工具卡合并 tool/result 后保留最新原始事件类型
    expect(logs.some((l) => l.rawType === "tool/result")).toBe(true);
    expect(logs.some((l) => l.rawType === "assistant/status")).toBe(true);
  });

  it("filterLogEventsByType 大小写不敏感子串匹配；空串返回全部", () => {
    const logs = buildLogEventsFromEvents(events);
    expect(filterLogEventsByType(logs, "  ")).toHaveLength(logs.length);
    expect(
      filterLogEventsByType(logs, "THINK").map((l) => l.rawType)
    ).toEqual(["assistant/thinking"]);
    expect(
      filterLogEventsByType(logs, "assistant/").every((l) =>
        l.rawType?.includes("assistant/")
      )
    ).toBe(true);
    expect(filterLogEventsByType(logs, "no-match")).toEqual([]);
  });

  it("LogTab 接线包含类型筛选输入与过滤函数", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatInspector/LogTab.tsx"),
      "utf8"
    );
    expect(src).toContain('data-testid="log-type-filter"');
    expect(src).toContain("filterLogEventsByType(");
  });
});
