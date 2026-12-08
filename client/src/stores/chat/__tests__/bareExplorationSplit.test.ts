/**
 * 2026-12-08：裸探索抽离的**防误折叠**回归。
 *
 * 只有确实发生过工具调用的消息才允许把「过程旁白」抽进 thinking（折叠）；
 * 纯文本最终回答不得被内容正则误判（真机 `session_mwimnz3w19d293532a`）。
 */
import { describe, expect, it } from "vitest";
import { reorderExplorationBlocks } from "../chat-toolcall.slice";
import type { MessageBlock } from "../../../types";

function textBlock(content: string): MessageBlock {
  return { id: "t1", type: "text", content, groupId: "g1" };
}

function toolCallBlock(): MessageBlock {
  return {
    id: "tc1",
    type: "tool_call",
    content: "",
    groupId: "g1",
    toolCall: { id: "tc-1", name: "read_file", arguments: {} },
  };
}

describe("reorderExplorationBlocks — 纯文本回答不抽离", () => {
  it("无 tool_call ⇒ 正文原样保留（含重试/这说明等词）", () => {
    const content =
      "这说明幂等是重试安全的基础。\n\n工程上的价值在于：有了幂等，你才敢放心地重试。";
    const out = reorderExplorationBlocks([textBlock(content)]);

    expect(out).toHaveLength(1);
    expect(out[0].type).toBe("text");
    expect(out[0].content).toBe(content);
  });

  it("最后一次工具调用之后的最终答案不抽离（即使含「找不到」等词）", () => {
    const answer = "找不到配置文件时，会回落到默认配置，这是预期行为。";
    const out = reorderExplorationBlocks([toolCallBlock(), textBlock(answer)]);

    expect(out.some((b) => b.type === "thinking")).toBe(false);
    const text = out
      .filter((b) => b.type === "text")
      .map((b) => b.content)
      .join("");
    expect(text).toBe(answer);
  });

  it("有 tool_call ⇒ 过程旁白抽进 thinking，正文保留", () => {
    const out = reorderExplorationBlocks([
      textBlock("让我先看一下文件。\n\n## 结论\n\n实现正确。"),
      toolCallBlock(),
    ]);

    expect(out.some((b) => b.type === "thinking")).toBe(true);
    const text = out
      .filter((b) => b.type === "text")
      .map((b) => b.content)
      .join("");
    expect(text).toContain("实现正确");
    expect(text).not.toContain("让我先看一下文件");
  });
});
