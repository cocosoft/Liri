// 运行方式：bun run test（vitest）
/** Issue #2820：瞬态 status（已收到/空 compaction 占位）不得落盘/历史显示为正文。 */
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";
import { EventBasedStreamAggregator } from "../streaming/EventBasedStreamAggregator";

vi.mock("@/utils/planRestore", () => ({ restorePlanTasks: vi.fn() }));
vi.mock("../chat-history.slice", () => ({
  setSessionCache: vi.fn(),
  enqueueSaveBlocks: vi.fn(),
}));
vi.mock("@/services/httpClient", () => ({ http: { get: vi.fn() } }));

import { setMessagesImpl } from "../chat-message-set-messages";

function harness() {
  let state: Record<string, unknown> = { sessionFiles: [] };
  const set = (patch: Record<string, unknown>) => {
    state = { ...state, ...patch };
  };
  return {
    run: (m: Message[]) => setMessagesImpl(set as never, (() => state) as never, m),
    messages: () => (state.messages as Message[]) ?? [],
  };
}

describe("瞬态 status 持久化/展示过滤 (#2820)", () => {
  it("加载历史消息时过滤「已收到…」与空 compaction 占位，仅保留正文", () => {
    const h = harness();
    h.run([
      {
        id: "a1",
        role: "assistant",
        session_id: "sid-status",
        timestamp: 1000,
        content: "收到",
        blocks: [
          {
            id: "s1",
            type: "status",
            content: "⏳ 已收到，正在准备本轮请求（deepseek-v4-flash）…",
            isStreaming: false,
          },
          {
            id: "s2",
            type: "status",
            content: "",
            status: "compaction",
            phase: "compacting",
            isStreaming: false,
          },
          { id: "t1", type: "text", content: "收到", isStreaming: false },
        ] as never,
      },
    ]);
    const blocks = h.messages().find((m) => m.id === "a1")?.blocks ?? [];
    expect(blocks.filter((b) => b.type === "status")).toHaveLength(0);
    expect(blocks.some((b) => b.type === "text" && b.content === "收到")).toBe(true);
  });

  it("ai_thinking 的收到提示 status chunk 不派生可渲染 status 块", () => {
    const agg = new EventBasedStreamAggregator();
    agg.init([], "sid-status-agg");
    agg.appendChunk({
      type: "status",
      content: "⏳ 已收到，正在准备本轮请求…",
      statusType: "ai_thinking",
    } as never);
    const msgs = agg.deriveMessages();
    const blocks = msgs.flatMap((m) => m.blocks ?? []);
    expect(blocks.filter((b) => b.type === "status")).toHaveLength(0);
  });
});
