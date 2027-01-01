// 运行方式：bun run test（vitest）
/** Issue #2812：同一 inboxId 的审批块不得重复渲染。 */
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
  return { run: (m: Message[]) => setMessagesImpl(set as never, (() => state) as never, m), messages: () => (state.messages as Message[]) ?? [] };
}

const inbox = (status: "pending" | "replied") => ({
  type: "inbox" as const,
  id: `inbox-${status}`,
  inboxData: {
    inboxId: "same-inbox-id",
    type: "approval" as const,
    title: "工具审批",
    content: "todo_write",
    status,
    actions: [],
  },
});

describe("approval block dedupe (#2812)", () => {
  it("同一 inboxId 的历史 pending + replied 卡片合并为一张且保留已落定态", () => {
    const h = harness();
    h.run([
      {
        id: "a1",
        role: "assistant",
        session_id: "sid-approval",
        timestamp: 1000,
        content: "",
        blocks: [inbox("pending") as never, inbox("replied") as never],
      },
    ]);
    const out = h.messages();
    const blocks = out[0]?.blocks ?? [];
    const inboxBlocks = blocks.filter((b) => b.type === "inbox");
    expect(inboxBlocks).toHaveLength(1);
    expect(inboxBlocks[0].inboxData?.status).toBe("replied");
  });
});
