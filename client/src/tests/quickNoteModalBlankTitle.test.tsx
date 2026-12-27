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

async function saveWithContent(content: string) {
  const onClose = vi.fn();
  const { container } = render(<QuickNoteModal open onClose={onClose} />);
  const textarea = container.querySelector("textarea")!;
  fireEvent.change(textarea, { target: { value: content } });
  const buttons = screen.getAllByRole("button");
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => {
    expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
  });
  return mocks.saveFromChat.mock.calls[0][0] as { title: string };
}

describe("速记空白推导标题回退 (#1644)", () => {
  it("首行仅 Markdown 符号时标题非空白（回退时间戳）", async () => {
    const payload = await saveWithContent("** **\n正文内容");
    expect(payload.title.trim().length).toBeGreaterThan(0);
  });

  it("正常首行标题清理后保持", async () => {
    const payload = await saveWithContent("# 正常标题\n正文内容");
    expect(payload.title).toBe("正常标题");
  });
});
