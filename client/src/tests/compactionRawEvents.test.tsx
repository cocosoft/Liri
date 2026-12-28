import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CompactionSummaryBubble from "../components/ChatArea/CompactionSummaryBubble";

const mocks = vi.hoisted(() => ({
  getEvents: vi.fn(),
}));

vi.mock("../services/trajectoryService", () => ({
  trajectoryService: { getEvents: mocks.getEvents },
}));
vi.mock("../utils/handleError", () => ({ handleClientError: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getEvents.mockResolvedValue({
    events: [
      {
        seq: 1913,
        type: "user/message",
        time: 1,
        sessionId: "s1",
        data: { content: "folded-original-event-content" },
      },
    ],
    tailSeq: 4293,
    hasEarlier: false,
    hasMore: false,
  });
});

function message(content: string) {
  return {
    id: "compacted_112_4293",
    session_id: "s1",
    role: "assistant",
    content,
  } as never;
}

describe("CompactionSummaryBubble 原始事件查看", () => {
  it("点击查看原始事件后按摘要 seq 区间加载并展示事件", async () => {
    render(
      <CompactionSummaryBubble
        message={message(
          "【压缩摘要】折叠区间 seq 1913–4293，共 103 条消息。"
        )}
      />
    );
    const btn = screen.getByTestId("compaction-view-raw-events");
    fireEvent.click(btn);
    await waitFor(() =>
      expect(mocks.getEvents).toHaveBeenCalledWith("s1", {
        fromSeq: 1913,
        toSeq: 4293,
        limit: 500,
      })
    );
    await screen.findByText(/folded-original-event-content/);
    expect(screen.getByTestId("compaction-raw-events-modal")).toBeTruthy();
  });

  it("摘要无 seq 区间时不显示查看原始事件入口", () => {
    render(
      <CompactionSummaryBubble message={message("旧摘要无区间信息")} />
    );
    expect(screen.queryByTestId("compaction-view-raw-events")).toBeNull();
  });
});
