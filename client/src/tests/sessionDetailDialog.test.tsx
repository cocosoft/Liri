import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { SessionDetailDialog } from "../components/views/logs/SessionDetailDialog";
import type { SessionDetail } from "../services/monitorService";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);
const originalExecCommand = Object.getOwnPropertyDescriptor(
  document,
  "execCommand",
);

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  }
  if (originalExecCommand) {
    Object.defineProperty(document, "execCommand", originalExecCommand);
  } else {
    delete (document as unknown as { execCommand?: unknown }).execCommand;
  }
});

function makeSession(): SessionDetail {
  return {
    sessionId: "session-1",
    title: "Test Session",
    totalRequests: 1,
    totalTokens: 120,
    totalCostUsd: 0.1234,
    firstCallAt: "2026-12-26T10:00:00.000Z",
    lastCallAt: "2026-12-26T10:01:00.000Z",
    models: ["model-a"],
    providers: ["provider-a"],
    totalInputTokens: 100,
    totalOutputTokens: 20,
    totalCacheReadTokens: 0,
    totalCacheCreateTokens: 0,
    totalReasoningTokens: 0,
    calls: [
      {
        requestId: "req-1",
        timestamp: "2026-12-26T10:00:00.000Z",
        model: "model-a",
        provider: "provider-a",
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.1234,
        durationMs: 500,
        request: { prompt: "hello" },
        response: { content: "world" },
      },
    ],
  };
}

describe("SessionDetailDialog 复制", () => {
  it("复制整个会话与单次调用 JSON 并显示成功反馈", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const session = makeSession();
    const { unmount } = render(
      <SessionDetailDialog
        session={session}
        isDark={false}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "复制 JSON" }));
    expect(
      await screen.findByRole("button", { name: "已复制" }),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(
      JSON.stringify(session, null, 2),
    );

    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(
      await screen.findByRole("button", { name: "已复制" }),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenLastCalledWith(
      JSON.stringify(session.calls[0], null, 2),
    );
    unmount();
  });

  it("Clipboard 不可用且回退失败时显示失败反馈", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => false),
      configurable: true,
    });
    const { unmount } = render(
      <SessionDetailDialog
        session={makeSession()}
        isDark={false}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    expect(
      await screen.findByRole("button", { name: "复制失败" }),
    ).toBeInTheDocument();
    unmount();
  });
});
