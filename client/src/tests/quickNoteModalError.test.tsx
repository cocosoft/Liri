import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  saveFromChat: vi.fn(),
  toastInfo: vi.fn(),
  handleClientError: vi.fn(),
}));

vi.mock("../services/knowledgeService", () => ({
  knowledgeService: { saveFromChat: mocks.saveFromChat },
}));
vi.mock("../stores/toastStore", () => ({ toastInfo: mocks.toastInfo }));
vi.mock("@/utils/handleError", () => ({
  handleClientError: mocks.handleClientError,
}));

import QuickNoteModal from "../components/common/QuickNoteModal";

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.saveFromChat.mockRejectedValue(new Error("QUICK_FAIL"));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("速记弹窗保存失败错误提示 (#1344)", () => {
  it("保存失败时弹窗内可见错误且不关闭弹窗", async () => {
    const onClose = vi.fn();
    const { container } = render(<QuickNoteModal open onClose={onClose} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "速记内容" } });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() => {
      expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
      expect(screen.getByText("QUICK_FAIL")).toBeInTheDocument();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("QUICK_FAIL")).toBeInTheDocument();
  });
});
