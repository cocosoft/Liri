/**
 * P0-2（2026-12-06）：过程旁白折叠。
 *
 * 真机 `session_mxa7h10r0a91d1ba17`：一轮回复里 16 段「我先把…/让我再…」的
 * 旁白 text 块与最终答案同屏铺开，观感是"AI 回复破裂"。
 *
 * 判据只读结构：**其后仍有 tool_call 的 text 块**是过程旁白 ⇒ 折进「查看过程」；
 * 最后一次工具调用之后的正文是最终答案 ⇒ 直接可见。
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

import ChatMessage from "../ChatMessage";
import { useChatStore } from "../../../stores/chat";
import type { Message, MessageBlock } from "../../../types";

function assistantWithBlocks(id: string, blocks: MessageBlock[]): Message {
  return {
    id,
    role: "assistant",
    content: "",
    blocks,
    timestamp: 1_700_000_000_000,
    session_id: "s-narration-fold",
  } as Message;
}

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

beforeEach(() => {
  cleanup();
  useChatStore.setState({ isStreaming: false });
});

describe("过程旁白折叠（P0-2）", () => {
  it("工具调用之间的旁白折入「查看过程」，最终答案直接可见", () => {
    const blocks: MessageBlock[] = [
      { id: "b1", type: "text", content: "旁白一：先读文件", groupId: "g1" },
      toolCallBlock("b2", "g1"),
      { id: "b3", type: "text", content: "旁白二：再改文件", groupId: "g2" },
      toolCallBlock("b4", "g2"),
      { id: "b5", type: "text", content: "最终答案：全部完成", groupId: "g3" },
    ];
    render(
      <ChatMessage message={assistantWithBlocks("a-narr-1", blocks)} />,
    );

    // 旁白默认隐藏（在折叠组内），最终答案保持可见
    expect(screen.queryByText(/旁白一/)).toBeNull();
    expect(screen.queryByText(/旁白二/)).toBeNull();
    expect(screen.getByText(/最终答案/)).toBeTruthy();
    // 连续旁白 + 工具调用合并为**一个**「查看过程」入口
    expect(screen.getAllByText("chat.viewProcess")).toHaveLength(1);

    // 展开后旁白可见（不得因折叠丢内容）
    fireEvent.click(screen.getByText("chat.viewProcess"));
    expect(screen.getByText(/旁白一/)).toBeTruthy();
    expect(screen.getByText(/旁白二/)).toBeTruthy();
  });

  it("没有工具调用的纯文本回复原样可见", () => {
    const blocks: MessageBlock[] = [
      { id: "t1", type: "text", content: "普通回答正文", groupId: "g1" },
    ];
    render(
      <ChatMessage message={assistantWithBlocks("a-narr-2", blocks)} />,
    );

    expect(screen.getByText(/普通回答正文/)).toBeTruthy();
    expect(screen.queryByText("chat.viewProcess")).toBeNull();
  });
});
