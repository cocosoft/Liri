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

  // 2026-12-09（session_mxene16h360a2fef4b Q2）：Store 层会改写 blocks 并落盘，
  // 必须与渲染层 `isNarrationText` 共用 `pinned` / 长度上限保护，否则形成二次损伤。
  it("pinned 块永不抽离（渲染层承诺「永不折叠」的块不得被落盘改写）", () => {
    const content = "让我先看一下文件。\n\n## 结论\n\n实现正确。";
    const pinned: MessageBlock = { ...textBlock(content), pinned: true };

    const out = reorderExplorationBlocks([pinned, toolCallBlock()]);

    expect(out.some((b) => b.type === "thinking")).toBe(false);
    const text = out
      .filter((b) => b.type === "text")
      .map((b) => b.content)
      .join("");
    expect(text).toBe(content);
  });

  it("长正文（> 200 字）整体保留，不把开头旁白抽进 thinking", () => {
    const content = "让我先看一下文件。\n\n" + "这是正文内容。".repeat(40);

    const out = reorderExplorationBlocks([textBlock(content), toolCallBlock()]);

    expect(out.some((b) => b.type === "thinking")).toBe(false);
    const text = out
      .filter((b) => b.type === "text")
      .map((b) => b.content)
      .join("");
    expect(text).toBe(content);
  });
});
