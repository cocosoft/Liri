import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

vi.mock("@/utils/planRestore", () => ({ restorePlanTasks: vi.fn() }));
vi.mock("../chat-history.slice", () => ({
  setSessionCache: vi.fn(),
  enqueueSaveBlocks: vi.fn(),
}));

import { setMessagesImpl } from "../chat-message-set-messages";

const SID = "sid-compaction-summary";

function msg(
  partial: Partial<Message> & Pick<Message, "id" | "role">
): Message {
  return {
    session_id: SID,
    timestamp: 1000,
    content: "",
    ...partial,
  } as Message;
}

function harness() {
  let state: Record<string, unknown> = { sessionFiles: [] };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  return {
    run: (messages: Message[]) =>
      setMessagesImpl(set as never, (() => state) as never, messages),
    messages: () => state.messages as Message[],
  };
}

describe("setMessagesImpl — 压缩摘要消息独立保留", () => {
  it("压缩摘要不被相邻普通 assistant 合并，保留 compacted_ id 与 metadata", () => {
    const h = harness();
    h.run([
      msg({ id: "u1", role: "user", content: "继续", lastEventSeq: 1 }),
      msg({
        id: "a1",
        role: "assistant",
        content: "前一段普通回复",
        lastEventSeq: 2,
      }),
      msg({
        id: "compacted_112_4293",
        role: "assistant",
        content: "【压缩摘要】折叠区间 seq 1913–4293，共 103 条消息。",
        lastEventSeq: 3,
        metadata: { compactionSummary: true },
      }),
      msg({
        id: "a2",
        role: "assistant",
        content: "后一段普通回复",
        lastEventSeq: 4,
      }),
    ]);
    const out = h.messages();
    const ids = out.map((m) => m.id);
    expect(ids).toContain("compacted_112_4293");
    expect(ids).toContain("a1");
    expect(ids).toContain("a2");
    const summary = out.find((m) => m.id === "compacted_112_4293");
    expect(summary?.metadata).toMatchObject({ compactionSummary: true });
  });
});
