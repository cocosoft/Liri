// 运行方式：bun run test（vitest）
/** Issue #2817 二次修复：存量被污染会话加载时，thinking 被转写的正文不得再作为正文显示。 */
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/types";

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

describe("存量 think-only 污染清洗（#2817）", () => {
  it("assistant text 块与 thinking 完全一致时删除正文 text 并清空 content", () => {
    const h = harness();
    const polluted = "用户要求:todo_write 建 2 个待办…为了效率,我先并行 todo_write + bash。";
    h.run([
      {
        id: "a1",
        role: "assistant",
        session_id: "sid-pollute",
        timestamp: 1000,
        content: polluted,
        blocks: [
          { id: "th", type: "thinking", content: polluted, isStreaming: false },
          { id: "tx", type: "text", content: polluted, isStreaming: false },
          {
            id: "tc",
            type: "tool_call",
            toolCallId: "call_1",
            toolCall: { id: "call_1", name: "bash", arguments: {} },
          },
        ] as never,
      },
    ]);
    const out = h.messages();
    const msg = out.find((m) => m.id === "a1");
    expect(msg).toBeTruthy();
    expect(msg!.blocks?.some((b) => b.type === "text" && b.content === polluted)).toBe(false);
    expect(msg!.content ?? "").not.toContain("为了效率");
    expect(msg!.blocks?.some((b) => b.type === "thinking")).toBe(true);
  });

  it("正常正文与 thinking 不同时保留", () => {
    const h = harness();
    h.run([
      {
        id: "a2",
        role: "assistant",
        session_id: "sid-pollute",
        timestamp: 1000,
        content: "最终答复",
        blocks: [
          { id: "th", type: "thinking", content: "内部思考", isStreaming: false },
          { id: "tx", type: "text", content: "最终答复", isStreaming: false },
        ] as never,
      },
    ]);
    const msg = h.messages().find((m) => m.id === "a2");
    expect(msg?.blocks?.some((b) => b.type === "text" && b.content === "最终答复")).toBe(true);
    expect(msg?.content).toBe("最终答复");
  });
});
