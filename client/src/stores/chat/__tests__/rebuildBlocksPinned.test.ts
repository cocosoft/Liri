/**
 * 2026-12-08：历史消息重建的正文可见性回归。
 *
 * 真机 `session_mxea0490cddd2065b9` / `session_mx433mdt40288b9d5b`：
 * 正文之后继续调工具时，整篇正文被「过程旁白」折叠。
 * 无 blocks 的存量消息走 `rebuildBlocksFromContent` 时会把 content 派生的
 * text 块排在工具调用之前 —— 这些块必须标记 `pinned`（固定可见）。
 */
import { describe, expect, it } from "vitest";
import { rebuildBlocksFromContent } from "../chat-toolcall.slice";
import type { Message, ToolCall } from "../../../types";

function legacyMessage(content: string, toolCalls: ToolCall[] = []): Message {
  return {
    id: "legacy-1",
    role: "assistant",
    content,
    timestamp: 1_700_000_000_000,
    session_id: "s-rebuild",
    tool_calls: toolCalls,
  } as Message;
}

const readFileCall: ToolCall = {
  id: "tc-1",
  name: "read_file",
  arguments: {},
  status: "completed",
};

describe("rebuildBlocksFromContent — 正文固定可见", () => {
  it("纯正文重建的 text 块为 pinned", () => {
    const blocks = rebuildBlocksFromContent(legacyMessage("普通回答正文"));

    const texts = blocks.filter((b) => b.type === "text");
    expect(texts).toHaveLength(1);
    expect(texts[0].content).toBe("普通回答正文");
    expect(texts[0].pinned).toBe(true);
  });

  it("正文与工具调用混合重建时，所有 content 派生的 text 块均为 pinned", () => {
    const blocks = rebuildBlocksFromContent(
      legacyMessage("先读文件。read_file 工具", [readFileCall]),
    );

    const texts = blocks.filter((b) => b.type === "text");
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.every((b) => b.pinned === true)).toBe(true);
    // 工具调用仍保留，不能被正文兜底吞掉
    expect(blocks.some((b) => b.type === "tool_call")).toBe(true);
  });
});
