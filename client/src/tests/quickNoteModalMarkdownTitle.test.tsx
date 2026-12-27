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

async function saveWithContent(content: string): Promise<string> {
  const { container, unmount } = render(
    <QuickNoteModal open onClose={vi.fn()} />,
  );
  const textarea = container.querySelector("textarea")!;
  fireEvent.change(textarea, { target: { value: content } });
  const buttons = screen.getAllByRole("button");
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => {
    expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
  });
  const title = (mocks.saveFromChat.mock.calls[0][0] as { title: string })
    .title;
  unmount();
  mocks.saveFromChat.mockClear();
  return title;
}

describe("速记标题移除行首 Markdown 标记 (#1694)", () => {
  it("移除无序列表、引用、有序列表前缀", async () => {
    expect(await saveWithContent("- TODO 事项")).toBe("TODO 事项");
    expect(await saveWithContent("> 重点记录")).toBe("重点记录");
    expect(await saveWithContent("1. 第一步")).toBe("第一步");
  });
});
