/**
 * 2026-12-06：压缩摘要消息折叠显示。
 *
 * 现场（真机 `sess-query-1`）：`compaction-summary-*` 以 assistant 气泡原样铺开 3583 字，
 * 并把 `<system-info>` 协议标签直接暴露给用户。摘要是喂给模型的内部历史，不是助手回复。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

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

const SUMMARY_CONTENT =
  "<system-info>\n这是对早期对话历史的压缩摘要，仅供模型继续任务使用。\n</system-info>";

function summaryMessage(
  id: string,
  metadata?: Record<string, unknown>,
): Message {
  return {
    id,
    role: "assistant",
    session_id: "s-compaction",
    timestamp: 1_700_000_000_000,
    content: SUMMARY_CONTENT,
    metadata,
  } as Message;
}

beforeEach(() => {
  cleanup();
  useChatStore.setState({ isStreaming: false });
});

describe("压缩摘要折叠（2026-12-06）", () => {
  it("结构化标记命中 ⇒ 折叠为「历史摘要」，且剥掉 <system-info> 标签", () => {
    const { container } = render(
      <ChatMessage
        message={summaryMessage("summary-any-id", { compactionSummary: true })}
      />,
    );

    expect(screen.getByText(/chat\.compactionSummary/)).toBeTruthy();
    const details = container.querySelector("details");
    expect(details).toBeTruthy();
    // 默认收起（摘要正文不占据首屏）
    expect(details?.open).toBe(false);
    // 协议标签不得泄漏到用户可见文本
    expect(container.textContent).not.toContain("system-info");
    expect(container.textContent).toContain("压缩摘要");
  });

  it("存量数据无标记 ⇒ 按派生 id 前缀识别（compacted_）", () => {
    const { container } = render(
      <ChatMessage message={summaryMessage("compacted_1_20")} />,
    );
    expect(container.querySelector("details")).toBeTruthy();
  });

  /**
   * 2026-12-06 真机 `session_mxa7h10r0a91d1ba17`：Tier2 裁剪提示以 `user` 角色注入，
   * 旧前端把它渲染成用户发言并原样显示 `<snip-boundary>` 协议标签。
   */
  it("Tier2 裁剪提示 ⇒ 折叠为「历史消息已裁剪」，不伪装成用户发言", () => {
    const { container } = render(
      <ChatMessage
        message={
          {
            id: "u-snip",
            role: "user",
            session_id: "s-snip",
            timestamp: 1_700_000_000_000,
            content:
              "<snip-boundary>\n  为控制上下文体积，已裁剪中间的 39 个工具调用轮次。\n</snip-boundary>",
          } as Message
        }
      />,
    );

    expect(screen.getByText(/chat\.snipBoundary/)).toBeTruthy();
    const details = container.querySelector("details");
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(container.textContent).not.toContain("snip-boundary");
    expect(container.textContent).toContain("39 个工具调用轮次");
    // 不是用户发言 ⇒ 不提供复制/回复/编辑等用户消息操作
    expect(screen.queryByText(/chat\.copyMessage/)).toBeNull();
  });

  /**
   * 2026-12-11 真机 `session_mxhtsz9ea02caf5fca`：生产里压缩摘要以 **`role: 'user'`** 落盘
   * （它是喂给模型的历史，不是用户发言）。旧渲染按 `isUser` 给了右对齐用户气泡、用户头像
   * 与「复制 / 回复 / 编辑」操作 ⇒ 用户看到"多出来一条自己发的消息（历史摘要）"。
   */
  it("以 user 角色落盘的压缩摘要 ⇒ 不按用户发言渲染（左对齐、无用户操作/头像）", () => {
    const { container } = render(
      <ChatMessage
        message={
          {
            id: "compaction-summary-1",
            role: "user",
            session_id: "s-compaction",
            timestamp: 1_700_000_000_000,
            content: SUMMARY_CONTENT,
            metadata: { compactionSummary: true },
          } as Message
        }
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain("justify-start");
    expect(root.className).not.toContain("justify-end");
    // 不是用户发言 ⇒ 不提供用户消息操作，也不显示用户头像
    expect(screen.queryByText(/chat\.copyMessage/)).toBeNull();
    expect(screen.queryByText(/chat\.reply/)).toBeNull();
    expect(screen.queryByText("U")).toBeNull();
  });

  it("普通 assistant 消息不受影响", () => {
    const { container } = render(
      <ChatMessage
        message={
          {
            id: "a-normal",
            role: "assistant",
            session_id: "s-compaction",
            timestamp: 1_700_000_000_000,
            content: "正常回答正文",
          } as Message
        }
      />,
    );
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).toContain("正常回答正文");
  });
});
