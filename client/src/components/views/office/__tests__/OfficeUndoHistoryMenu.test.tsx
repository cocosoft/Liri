/**
 * OfficeUndoHistoryMenu — 历史版本菜单（阶段 2 边界补齐）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const listDocHistoryMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeApi", () => ({
  officeApi: {
    listDocHistory: listDocHistoryMock,
  },
}));

import { OfficeUndoHistoryMenu } from "../OfficeUndoHistoryMenu";

const ENTRIES = [
  {
    version: 0,
    id: "h2",
    timestamp: 1_767_000_000_000,
    operation: "edit",
    label: "第二次编辑",
    fileName: "a.docx",
    beforeBytes: 2,
    afterBytes: 2,
    sessionId: "s1",
    restorable: true,
  },
  {
    version: 1,
    id: "h1",
    timestamp: 1_766_999_000_000,
    operation: "edit",
    label: "第一次编辑",
    fileName: "a.docx",
    beforeBytes: 2,
    afterBytes: 2,
    sessionId: "s1",
    restorable: true,
  },
  {
    version: 2,
    id: "h0",
    timestamp: 1_766_998_000_000,
    operation: "create",
    label: "新建",
    fileName: "a.docx",
    beforeBytes: 0,
    afterBytes: 2,
    sessionId: "s1",
    restorable: false,
  },
];

describe("OfficeUndoHistoryMenu", () => {
  beforeEach(() => {
    listDocHistoryMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("展开时拉取历史版本，点击可恢复条目按 version 回滚", async () => {
    listDocHistoryMock.mockResolvedValue({ ok: true, entries: ENTRIES });
    const onUndo = vi.fn().mockResolvedValue(undefined);
    const target = "C:\\out\\a.docx";
    render(<OfficeUndoHistoryMenu target={target} onUndo={onUndo} />);

    fireEvent.click(screen.getByTestId("undo-history-toggle"));
    await waitFor(() =>
      expect(listDocHistoryMock).toHaveBeenCalledWith(target),
    );
    expect(screen.getByTestId("undo-history-menu")).toBeTruthy();
    expect(screen.getByTestId("undo-history-item-0")).toHaveTextContent(
      "第二次编辑",
    );

    fireEvent.click(screen.getByTestId("undo-history-item-1"));
    await waitFor(() => expect(onUndo).toHaveBeenCalledWith(1));
    expect(screen.queryByTestId("undo-history-menu")).toBeNull();
  });

  it("不可恢复的新建条目置灰且不触发回滚", async () => {
    listDocHistoryMock.mockResolvedValue({ ok: true, entries: ENTRIES });
    const onUndo = vi.fn();
    render(<OfficeUndoHistoryMenu target="/out/a.docx" onUndo={onUndo} />);
    fireEvent.click(screen.getByTestId("undo-history-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("undo-history-item-2")).toBeTruthy(),
    );
    const item = screen.getByTestId("undo-history-item-2") as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("空历史与加载失败如实展示", async () => {
    listDocHistoryMock.mockResolvedValueOnce({ ok: true, entries: [] });
    const { unmount } = render(
      <OfficeUndoHistoryMenu target="/out/empty.docx" onUndo={() => {}} />,
    );
    fireEvent.click(screen.getByTestId("undo-history-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("undo-history-empty")).toBeTruthy(),
    );
    unmount();

    listDocHistoryMock.mockResolvedValueOnce({
      ok: false,
      entries: [],
      error: "后端不可用",
    });
    render(<OfficeUndoHistoryMenu target="/out/fail.docx" onUndo={() => {}} />);
    fireEvent.click(screen.getByTestId("undo-history-toggle"));
    await waitFor(() =>
      expect(screen.getByTestId("undo-history-error")).toHaveTextContent(
        "后端不可用",
      ),
    );
  });
});
