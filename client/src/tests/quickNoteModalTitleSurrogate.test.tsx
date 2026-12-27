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
  mocks.saveFromChat.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("速记标题代理对截断 (#1336)", () => {
  it("首行 19 字符 + emoji 推导标题保留完整 emoji", async () => {
    const onClose = vi.fn();
    const content = `${"a".repeat(19)}😀`;
    const { container } = render(<QuickNoteModal open onClose={onClose} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, { target: { value: content } });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);

    await waitFor(() => {
      expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
    });
    const payload = mocks.saveFromChat.mock.calls[0][0] as { title: string };
    expect(payload.title).toBe(content);
  });
});
