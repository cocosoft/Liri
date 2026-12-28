import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildLogEventsFromEvents,
  partitionOrphanLogEventsBeforeTurns,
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

describe("分组会话日志事件序归属（Issue #1710）", () => {
  it("buildLogEventsFromEvents 为各类日志保留 seq", () => {
    const logs = buildLogEventsFromEvents([
      ev(1, "user/message", { content: "first", messageId: "m1" }),
      ev(2, "assistant/text", { content: "reply", messageId: "m2" }),
      ev(3, "assistant/tool_call", {
        toolCallId: "t1",
        name: "bash",
        args: {},
      }),
    ]);
    expect(logs.map((l) => l.seq)).toEqual([1, 2, 3]);
  });

  it("partitionOrphanLogEventsBeforeTurns 按 turn/start 分配 leading 与 trailing", () => {
    const orphanLogs = [
      { seq: 1, key: "u1" },
      { seq: 17, key: "u2" },
      { seq: 104, key: "u3" },
      { seq: 130, key: "tail" },
    ];
    const result = partitionOrphanLogEventsBeforeTurns(orphanLogs, [
      { startSeq: 6 },
      { startSeq: 22 },
      { startSeq: 109 },
      { startSeq: 127 },
    ]);
    expect(result.leadingByTurn.map((group) => group.map((l) => l.key))).toEqual([
      ["u1"],
      ["u2"],
      ["u3"],
      [],
    ]);
    expect(result.trailing.map((l) => l.key)).toEqual(["tail"]);
  });

  it("LogTab 分组视图使用 partitionOrphanLogEventsBeforeTurns 并计入 leading user 统计", () => {
    const src = readFileSync(
      resolve(process.cwd(), "src/components/ChatInspector/LogTab.tsx"),
      "utf8"
    );
    expect(src).toContain("partitionOrphanLogEventsBeforeTurns(");
    expect(src).toContain("leadingByTurn");
  });
});
