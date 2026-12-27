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

describe("速记弹窗编辑清除错误提示 (#1598)", () => {
  it("保存失败后编辑内容清除错误，再次失败可重新显示", async () => {
    const onClose = vi.fn();
    const { container } = render(<QuickNoteModal open onClose={onClose} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "失败内容" } });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => {
      expect(screen.getByText("QUICK_FAIL")).toBeInTheDocument();
    });

    fireEvent.change(textarea, { target: { value: "修改内容" } });
    expect(screen.queryByText("QUICK_FAIL")).not.toBeInTheDocument();

    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => {
      expect(screen.getByText("QUICK_FAIL")).toBeInTheDocument();
    });
  });
});
