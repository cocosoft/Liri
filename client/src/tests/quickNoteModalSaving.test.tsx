import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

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
  mocks.saveFromChat.mockReset();
  mocks.toastInfo.mockReset();
  mocks.handleClientError.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("QuickNoteModal 保存中关闭防护 (#1280)", () => {
  it("保存中 Esc/点击遮罩不关闭，完成后关闭一次", async () => {
    let resolveSave!: () => void;
    mocks.saveFromChat.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      }),
    );
    const onClose = vi.fn();
    const { container } = render(<QuickNoteModal open onClose={onClose} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: "速记内容" } });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => {
      expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
    });

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(container.querySelector(".fixed.inset-0")!);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("非保存中 Esc 与点击遮罩可正常关闭", () => {
    const onClose = vi.fn();
    const first = render(<QuickNoteModal open onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = render(<QuickNoteModal open onClose={onClose} />);
    fireEvent.click(second.container.querySelector(".fixed.inset-0")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
