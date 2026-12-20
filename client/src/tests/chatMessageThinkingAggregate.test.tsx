/**
 * #29（2026-10-30 遗留收口）：同一消息内多个 thinking 块聚合为 1 个「思考过程」折叠条。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

import ChatMessage from "../components/ChatArea/ChatMessage";
import { useChatStore } from "../stores/chat";
import { mergeMessageThinkingBlocks } from "../utils/chatMessageFold";
import type { Message, MessageBlock } from "../types";

function toolCallBlock(id: string, groupId: string): MessageBlock {
  return {
    id,
    type: "tool_call",
    content: "",
    groupId,
    toolCall: {
      id: `tc-${id}`,
      name: "read_file",
      arguments: {},
      status: "completed",
    },
  };
}

function assistantWithBlocks(id: string, blocks: MessageBlock[]): Message {
  return {
    id,
    role: "assistant",
    content: "",
    blocks,
    timestamp: 1_700_000_000_000,
    session_id: "s-thinking-aggregate",
    finishReason: "tool_use",
  } as Message;
}

describe("mergeMessageThinkingBlocks", () => {
  it("0 / 1 个非空 thinking ⇒ 原样返回", () => {
    const one: MessageBlock[] = [
      { id: "t1", type: "thinking", content: "唯一思考" },
      toolCallBlock("b1", "g1"),
    ];
    expect(mergeMessageThinkingBlocks(one)).toBe(one);

    const empty: MessageBlock[] = [
      { id: "t0", type: "thinking", content: "" },
      toolCallBlock("b2", "g1"),
    ];
    expect(mergeMessageThinkingBlocks(empty)).toBe(empty);
  });

  it("多个 thinking 合并到首个位置，按顺序拼接并保留流式态", () => {
    const blocks: MessageBlock[] = [
      { id: "t1", type: "thinking", content: "第一段", isStreaming: false },
      toolCallBlock("b1", "g1"),
      { id: "t2", type: "thinking", content: "第二段", isStreaming: true },
      { id: "t3", type: "thinking", content: "  " },
      toolCallBlock("b2", "g2"),
    ];
    const merged = mergeMessageThinkingBlocks(blocks);
    const thinking = merged.filter((b) => b.type === "thinking");
    expect(thinking).toHaveLength(1);
    expect(thinking[0]?.id).toBe("t1");
    expect(thinking[0]?.content).toBe("第一段\n\n第二段");
    expect(thinking[0]?.isStreaming).toBe(true);
    expect(merged.findIndex((b) => b.type === "thinking")).toBe(0);
  });
});

describe("ChatMessage 思考过程聚合渲染", () => {
  beforeEach(() => {
    cleanup();
    useChatStore.setState({ isStreaming: false });
  });

  it("跨多个过程组仍只渲染 1 个「思考过程」折叠条，且内容不丢失", () => {
    const longBody =
      "## 结论\n\n" + "这是一段用于分隔过程组的正文。".repeat(20);
    const blocks: MessageBlock[] = [
      { id: "t1", type: "thinking", content: "第一段思考", groupId: "g1" },
      toolCallBlock("b1", "g1"),
      { id: "txt", type: "text", content: longBody, groupId: "g2" },
      { id: "t2", type: "thinking", content: "第二段思考", groupId: "g2" },
      toolCallBlock("b2", "g2"),
      { id: "t3", type: "thinking", content: "第三段思考", groupId: "g3" },
      toolCallBlock("b3", "g3"),
    ];
    render(<ChatMessage message={assistantWithBlocks("a-think-1", blocks)} />);

    // 逐个点开「查看过程」，全消息仍只有一个思考条
    const gates = screen.queryAllByText("chat.viewProcess");
    for (const gate of gates) fireEvent.click(gate);
    const thinkingRows = screen.getAllByText("chat.thoughtProcess");
    expect(thinkingRows).toHaveLength(1);

    fireEvent.click(thinkingRows[0]!.closest("button")!);
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("第一段思考");
    expect(pre?.textContent).toContain("第二段思考");
    expect(pre?.textContent).toContain("第三段思考");
  });
});
