import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import QueuedInputsBar from "../components/ChatArea/QueuedInputsBar";

const mocks = vi.hoisted(() => ({
  getInputQueue: vi.fn(),
  updateInputQueueItem: vi.fn(),
  reorderInputQueue: vi.fn(),
  startInputQueueItem: vi.fn(),
  cancelQueuedInput: vi.fn(),
}));

vi.mock("../services/sessionService", () => ({
  sessionService: mocks,
}));
vi.mock("../utils/handleError", () => ({
  handleClientError: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getInputQueue.mockResolvedValue({
    items: [
      { inputId: "i1", text: "first", source: "user", status: "queued", createdAt: 1 },
      { inputId: "i2", text: "second", source: "user", status: "queued", createdAt: 2 },
    ],
    queueRevision: "rev",
  });
  mocks.updateInputQueueItem.mockResolvedValue({ ok: true });
  mocks.reorderInputQueue.mockResolvedValue({ ok: true });
  mocks.startInputQueueItem.mockResolvedValue({ ok: true });
  mocks.cancelQueuedInput.mockResolvedValue({ ok: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("QueuedInputsBar 输入队列操作", () => {
  it("支持提前开始、编辑保存、下移重排与取消", async () => {
    render(<QueuedInputsBar sessionId="s1" />);
    await screen.findByText("first");

    fireEvent.click(screen.getAllByText("提前开始")[0]);
    await waitFor(() =>
      expect(mocks.startInputQueueItem).toHaveBeenCalledWith("s1", "i1"),
    );

    fireEvent.click(screen.getAllByText("编辑")[0]);
    const input = screen.getByLabelText("编辑排队输入");
    fireEvent.change(input, { target: { value: "first edited" } });
    fireEvent.click(screen.getAllByText("保存")[0]);
    await waitFor(() =>
      expect(mocks.updateInputQueueItem).toHaveBeenCalledWith(
        "s1",
        "i1",
        "first edited",
      ),
    );

    fireEvent.click(screen.getAllByLabelText("下移")[0]);
    await waitFor(() =>
      expect(mocks.reorderInputQueue).toHaveBeenCalledWith("s1", ["i2", "i1"]),
    );

    // 重排后 i2 在首位
    fireEvent.click(screen.getAllByText("取消")[0]);
    await waitFor(() =>
      expect(mocks.cancelQueuedInput).toHaveBeenCalledWith("s1", "i2"),
    );
  });
});
