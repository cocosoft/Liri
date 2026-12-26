import { describe, expect, it } from "vitest";
import type { LiriEvent } from "@/types";
import { deriveConversationBlocks } from "../deriveConversationBlocks";

function ev(
  seq: number,
  type: LiriEvent["type"],
  data: Record<string, unknown> = {},
): LiriEvent {
  return {
    type,
    seq,
    time: 1000 + seq,
    sessionId: "sid-test",
    data: data as never,
  };
}

describe("deriveConversationBlocks — image offload notice", () => {
  it("context/image-offload 生成 image_offload 状态块", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "看图" }),
      ev(3, "assistant/text", { content: "好的" }),
      ev(4, "context/image-offload", {
        protocol: "openai",
        resolvedModel: "vision-model",
        attached: 1,
        omitted: [
          { path: "/tmp/a.png", reason: "image_count_limit" },
          { path: "/tmp/b.png", reason: "total_bytes_limit" },
        ],
      }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const assistant = msgs.find((m) => m.role === "assistant");
    const block = assistant?.blocks?.find(
      (b) => b.type === "status" && b.status === "image_offload",
    );
    expect(block).toBeDefined();
    expect(block?.imageOffloadData).toEqual({
      attached: 1,
      omitted: 2,
      model: "vision-model",
    });
  });

  it("omitted 为空时不生成提示块", () => {
    const events: LiriEvent[] = [
      ev(1, "turn/start", { turn: 1 }),
      ev(2, "user/message", { content: "看图" }),
      ev(3, "assistant/text", { content: "好的" }),
      ev(4, "context/image-offload", {
        protocol: "openai",
        attached: 2,
        omitted: [],
      }),
      ev(5, "turn/end", { turn: 1 }),
    ];
    const msgs = deriveConversationBlocks(events);
    const assistant = msgs.find((m) => m.role === "assistant");
    expect(
      assistant?.blocks?.some(
        (b) => b.type === "status" && b.status === "image_offload",
      ),
    ).toBe(false);
  });
});
