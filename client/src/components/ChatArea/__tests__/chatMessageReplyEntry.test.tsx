/**
 * 引用回复入口（2026-12-02）：消息操作里的「回复」必须真的写入 `store.replyMessage`。
 *
 * 背景：`ChatInput` 的引用横幅、`replyToId`、发送前缀此前都在，但**消息操作里没有入口**，
 * 整条链路不可达。本用例锁住入口接线（用户 / 助手消息各一条）。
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
import type { Message } from "../../../types";

function buildMessage(role: "user" | "assistant", id: string): Message {
  return {
    id,
    role,
    content: "测试内容",
    timestamp: 1_700_000_000_000,
    session_id: "s-reply-entry",
  } as Message;
}

beforeEach(() => {
  cleanup();
  useChatStore.setState({ replyMessage: null, isStreaming: false });
});

describe("引用回复入口", () => {
  it("用户消息点「回复」⇒ store.replyMessage 指向该消息", () => {
    const message = buildMessage("user", "u-reply-1");
    render(<ChatMessage message={message} />);

    fireEvent.click(screen.getByLabelText("chat.reply"));

    expect(useChatStore.getState().replyMessage?.id).toBe("u-reply-1");
  });

  it("助手消息点「回复」⇒ store.replyMessage 指向该消息", () => {
    const message = buildMessage("assistant", "a-reply-1");
    render(<ChatMessage message={message} />);

    fireEvent.click(screen.getByLabelText("chat.reply"));

    expect(useChatStore.getState().replyMessage?.id).toBe("a-reply-1");
  });

  it("优先走 onReply 回调（父组件接管时不写 store）", () => {
    const message = buildMessage("user", "u-reply-2");
    const onReply = vi.fn();
    render(<ChatMessage message={message} onReply={onReply} />);

    fireEvent.click(screen.getByLabelText("chat.reply"));

    expect(onReply).toHaveBeenCalledWith(message);
    expect(useChatStore.getState().replyMessage).toBeNull();
  });
});
