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
    render(<ChatMessage message={assistantWithBlocks("a-narr-1", blocks)} />);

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
    render(<ChatMessage message={assistantWithBlocks("a-narr-2", blocks)} />);

    expect(screen.getByText(/普通回答正文/)).toBeTruthy();
    expect(screen.queryByText("chat.viewProcess")).toBeNull();
  });

  // 2026-12-08 回归（session_mxea0490cddd2065b9）：长正文之后继续调工具，
  // 整篇报告曾被折进「查看过程」。
  it("工具调用之前的长正文保持直接可见", () => {
    const longBody =
      "## 结论\n\n" + "这是一段必须被用户直接读到的正文。".repeat(20);
    const blocks: MessageBlock[] = [
      { id: "b1", type: "text", content: "先看代码。", groupId: "g1" },
      toolCallBlock("b2", "g1"),
      { id: "b3", type: "text", content: longBody, groupId: "g2" },
      toolCallBlock("b4", "g2"),
      { id: "b5", type: "text", content: "最后收尾。", groupId: "g3" },
    ];
    render(<ChatMessage message={assistantWithBlocks("a-narr-3", blocks)} />);

    expect(screen.getByText(/这是一段必须被用户直接读到的正文/)).toBeTruthy();
    // 短旁白仍按过程折叠
    expect(screen.queryByText(/先看代码/)).toBeNull();
  });

  // 2026-12-08 回归（session_mx433mdt40288b9d5b / session_mx7p4id5869b8e72f2）：
  // 完整答复之后紧跟 ask_user_question，答复曾被整体折叠。
  it("答复之后紧跟提问工具时答复仍直接可见", () => {
    const blocks: MessageBlock[] = [
      {
        id: "b1",
        type: "text",
        content: "完整答复：注册已完成，且已激活。",
        groupId: "g1",
      },
      {
        id: "b2",
        type: "tool_call",
        content: "",
        groupId: "g1",
        toolCall: {
          id: "tc-ask",
          name: "ask_user_question",
          arguments: {},
          status: "completed",
        },
      },
      {
        id: "b3",
        type: "question",
        content: "接下来要我做什么？",
        groupId: "g1",
        questionData: {
          questionId: "q-1",
          question: "接下来要我做什么？",
          header: "确认",
          options: [{ label: "继续" }],
        },
      },
    ];
    render(<ChatMessage message={assistantWithBlocks("a-narr-4", blocks)} />);

    expect(screen.getByText(/完整答复：注册已完成/)).toBeTruthy();
  });

  // 2026-12-08 回归：无 blocks 的兜底消息把 content 排在 tool_calls 之前，
  // 权威正文不得被当作过程旁白隐藏。
  it("无 blocks 时从 content 兜底的正文保持可见", () => {
    const message = {
      id: "a-narr-5",
      role: "assistant",
      content: "兜底正文：本轮已完成全部改动。",
      timestamp: 1_700_000_000_000,
      session_id: "s-narration-fold",
      tool_calls: [
        {
          id: "tc-1",
          name: "read_file",
          arguments: {},
          status: "completed",
        },
      ],
    } as Message;
    render(<ChatMessage message={message} />);

    expect(screen.getByText(/兜底正文：本轮已完成全部改动/)).toBeTruthy();
  });
});

/**
 * #2650：长工具循环单轮首屏 —— assistant 只有过程块、没有正文时，
 * 过程组默认折叠后会渲染成"空白气泡"（用户以为会话内容丢失）。
 * 必须给出可见占位，并保留「查看过程」入口可展开。
 */
describe("tool-only 助手消息占位（#2650）", () => {
  it("单轮 1 user + 1 assistant(0 正文) + 58 tool ⇒ 首屏有可见占位", () => {
    const blocks: MessageBlock[] = [
      { id: "s1", type: "thinking", content: "先看一下目录", groupId: "g1" },
      ...Array.from({ length: 58 }, (_, i) => toolCallBlock(`tc-${i}`, "g1")),
    ];
    // 仍在工具循环中：finishReason=tool_use 属正常工具收尾（不落"生成中断"兜底）
    const assistant = {
      ...assistantWithBlocks("a-tool-only-1", blocks),
      finishReason: "tool_use",
    } as Message;
    const user: Message = {
      id: "u-1",
      role: "user",
      content: "帮我分析这个仓库",
      timestamp: 1_700_000_000_000,
      session_id: "s-tool-only",
    } as Message;

    render(
      <>
        <ChatMessage message={user} />
        <ChatMessage message={assistant} />
      </>,
    );

    // 不能只有被折叠的「查看过程」入口而没有任何可见说明
    expect(screen.getByText("chat.toolOnlyPlaceholderDone")).toBeTruthy();
    expect(screen.getByText("chat.viewProcess")).toBeTruthy();
    expect(screen.getByText(/帮我分析这个仓库/)).toBeTruthy();
  });

  it("工具调用进行中 / 等待审批 ⇒ 占位显示执行中语义", () => {
    const blocks: MessageBlock[] = [
      {
        id: "tc-run",
        type: "tool_call",
        content: "",
        groupId: "g1",
        toolCall: {
          id: "tc-running",
          name: "bash",
          arguments: {},
          status: "running",
        },
      },
    ];
    render(
      <ChatMessage message={assistantWithBlocks("a-tool-only-2", blocks)} />,
    );

    expect(screen.getByText("chat.toolOnlyPlaceholderRunning")).toBeTruthy();
  });

  it("有正文的助手消息不显示占位", () => {
    const blocks: MessageBlock[] = [
      { id: "t1", type: "text", content: "普通回答正文", groupId: "g1" },
      toolCallBlock("b2", "g1"),
    ];
    render(
      <ChatMessage message={assistantWithBlocks("a-tool-only-3", blocks)} />,
    );

    expect(screen.getByText(/普通回答正文/)).toBeTruthy();
    expect(screen.queryByText("chat.toolOnlyPlaceholderDone")).toBeNull();
    expect(screen.queryByText("chat.toolOnlyPlaceholderRunning")).toBeNull();
  });
});
