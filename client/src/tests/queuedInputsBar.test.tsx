import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import QueuedInputsBar from "../components/ChatArea/QueuedInputsBar";

const mocks = vi.hoisted(() => ({
  getInputQueue: vi.fn(),
  updateInputQueueItem: vi.fn(),
  reorderInputQueue: vi.fn(),
  startInputQueueItem: vi.fn(),
  cancelQueuedInput: vi.fn(),
  toastError: vi.fn(),
  handleClientError: vi.fn(),
}));

vi.mock("../services/sessionService", () => ({
  sessionService: mocks,
}));
vi.mock("../utils/handleError", () => ({
  handleClientError: mocks.handleClientError,
}));
vi.mock("../stores/toastStore", () => ({
  toastError: mocks.toastError,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getInputQueue.mockResolvedValue({
    items: [
      {
        inputId: "i1",
        text: "first",
        source: "user",
        status: "queued",
        createdAt: 1,
      },
      {
        inputId: "i2",
        text: "second",
        source: "user",
        status: "queued",
        createdAt: 2,
      },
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

  it("#2746 切换会话后旧请求失败/返回不 toast、不上报且不覆盖新会话", async () => {
    let rejectOld!: (reason: unknown) => void;
    mocks.getInputQueue.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOld = reject;
        }),
    );
    mocks.getInputQueue.mockResolvedValueOnce({ items: [] });
    const { rerender } = render(<QueuedInputsBar sessionId="s-old" />);
    await waitFor(() =>
      expect(mocks.getInputQueue).toHaveBeenCalledWith("s-old"),
    );

    rerender(<QueuedInputsBar sessionId="s-new" />);
    await waitFor(() =>
      expect(mocks.getInputQueue).toHaveBeenCalledWith("s-new"),
    );
    rejectOld(new Error("Failed to fetch"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.handleClientError).not.toHaveBeenCalled();
    expect(screen.queryByText("first")).toBeNull();
  });

  it("#2746 404/abort 类错误静默处理，真实错误仍提示一次", async () => {
    mocks.getInputQueue.mockRejectedValueOnce(
      Object.assign(new Error("会话不存在"), { status: 404 }),
    );
    const { unmount } = render(<QueuedInputsBar sessionId="s-gone" />);
    await waitFor(() =>
      expect(mocks.getInputQueue).toHaveBeenCalledWith("s-gone"),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.toastError).not.toHaveBeenCalled();
    unmount();

    mocks.getInputQueue.mockRejectedValueOnce(new Error("network down"));
    render(<QueuedInputsBar sessionId="s-fail" />);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
  });

  it("轮询连续失败只提示/上报一次，恢复成功后新故障才再次提示", async () => {
    vi.useFakeTimers();
    try {
      mocks.getInputQueue.mockRejectedValue(
        new Error("读取会话输入队列失败"),
      );
      render(<QueuedInputsBar sessionId="s-poll" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.handleClientError).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(mocks.getInputQueue.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(mocks.toastError).toHaveBeenCalledTimes(1);
      expect(mocks.handleClientError).toHaveBeenCalledTimes(1);

      // 恢复成功
      mocks.getInputQueue.mockResolvedValue({ items: [] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(mocks.toastError).toHaveBeenCalledTimes(1);

      // 再次故障 ⇒ 新一轮提示
      mocks.getInputQueue.mockRejectedValue(new Error("network down"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(mocks.toastError).toHaveBeenCalledTimes(2);
      expect(mocks.handleClientError).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
