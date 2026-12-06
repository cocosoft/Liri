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

function summaryMessage(id: string, metadata?: Record<string, unknown>): Message {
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
