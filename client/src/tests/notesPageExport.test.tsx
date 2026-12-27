import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  listNotes: vi.fn(),
  getNote: vi.fn(),
  searchNotes: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  openMarkdown: vi.fn(),
  deleteNote: vi.fn(),
  batchDeleteNotes: vi.fn(),
  listSnapshots: vi.fn(),
  restoreSnapshot: vi.fn(),
  listTrash: vi.fn(),
  restoreTrash: vi.fn(),
  purgeTrash: vi.fn(),
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  renameNote: vi.fn(),
  moveNote: vi.fn(),
  triggerBlobDownload: vi.fn(),
}));

vi.mock("../services/notebookService", () => ({
  notebookService: mocks,
  NotebookRequestError: class NotebookRequestError extends Error {
    status: number;
    payload?: unknown;
    constructor(message: string, status: number, payload?: unknown) {
      super(message);
      this.status = status;
      this.payload = payload;
    }
  },
}));

vi.mock("../components/ChatArea/MarkdownRenderer", () => ({
  default: ({ content }: { content: string }) => (
    <div data-testid="md-render">{content}</div>
  ),
}));

vi.mock("../stores/toastStore", () => ({ toastInfo: vi.fn() }));
vi.mock("@/utils/handleError", () => ({ handleClientError: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../utils/exportMessage", () => ({
  triggerBlobDownload: mocks.triggerBlobDownload,
}));

import NotesPage from "../components/views/NotesPage";

const baseNote = {
  id: "note-1",
  title: "测试笔记",
  preview: "hello preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "C:/notes/note-1.ipynb",
  cellCount: 1,
  editable: true,
  isNote: true,
  format: "notebook" as const,
  revision: "rev-1",
  source: "manual",
  scope: "workspace" as const,
  tags: ["工作"],
  content: "hello content",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("笔记导出 Markdown (#1335/#1336)", () => {
  it("通过共享 triggerBlobDownload 触发下载且 Blob 类型/文件名正确", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "hello content",
      );
    });
    fireEvent.click(screen.getByTestId("notes-export-md"));
    await waitFor(() => {
      expect(mocks.triggerBlobDownload).toHaveBeenCalledTimes(1);
    });
    const [blob, filename] = mocks.triggerBlobDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    expect(filename).toBe("测试笔记.md");
    expect(blob.type).toBe("text/markdown;charset=utf-8");
    expect(await blob.text()).toBe("hello content");
  });

  it("导出文件名按码点截断保留边界 emoji", async () => {
    const emojiTitle = `${"a".repeat(59)}😀`;
    const emojiNote = { ...baseNote, title: emojiTitle };
    mocks.listNotes.mockResolvedValue([emojiNote]);
    mocks.getNote.mockResolvedValue(emojiNote);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "hello content",
      );
    });
    fireEvent.click(screen.getByTestId("notes-export-md"));
    await waitFor(() => {
      expect(mocks.triggerBlobDownload).toHaveBeenCalledTimes(1);
    });
    const [, filename] = mocks.triggerBlobDownload.mock.calls[0] as [
      Blob,
      string,
    ];
    expect(filename).toBe(`${emojiTitle}.md`);
    expect(filename).not.toContain("\uFFFD");
  });
});
