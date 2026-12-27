import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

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
  handleClientError: vi.fn(),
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
vi.mock("@/utils/handleError", () => ({
  handleClientError: mocks.handleClientError,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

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

async function renderLoaded(): Promise<void> {
  render(<NotesPage />);
  await waitFor(() => {
    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "hello content",
    );
  });
}

describe("弹窗内错误提示可见性 (#1337)", () => {
  it("历史恢复失败时错误显示在历史弹窗内", async () => {
    mocks.listSnapshots.mockResolvedValue([
      {
        snapshotId: "snap-a",
        title: "A 快照",
        savedAt: 1,
        format: "notebook",
      },
    ]);
    mocks.restoreSnapshot.mockRejectedValue(new Error("history failed"));
    await renderLoaded();

    fireEvent.click(screen.getByTestId("notes-history-open"));
    await waitFor(() => {
      expect(
        screen.getByTestId("notes-history-restore-snap-a"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-history-restore-snap-a"));
    await waitFor(() => {
      expect(mocks.restoreSnapshot).toHaveBeenCalled();
      expect(
        within(screen.getByTestId("notes-history-dialog")).getByText(
          "history failed",
        ),
      ).toBeInTheDocument();
    });
  });

  it("回收站恢复失败时错误显示在回收站弹窗内", async () => {
    mocks.listTrash.mockResolvedValue([
      {
        trashId: "trash-1",
        format: "notebook",
        title: "待恢复",
        originalPath: "C:/notes/trash.ipynb",
        deletedAt: "2026-12-27T03:00:00.000Z",
      },
    ]);
    mocks.restoreTrash.mockRejectedValue(new Error("trash failed"));
    await renderLoaded();

    fireEvent.click(screen.getByTestId("notes-trash-open"));
    await waitFor(() => {
      expect(
        screen.getByTestId("notes-trash-restore-trash-1"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-trash-restore-trash-1"));
    await waitFor(() => {
      expect(mocks.restoreTrash).toHaveBeenCalled();
      expect(
        within(screen.getByTestId("notes-trash-dialog")).getByText(
          "trash failed",
        ),
      ).toBeInTheDocument();
    });
  });

  it("保存设置失败时错误显示在设置弹窗内", async () => {
    mocks.updateSettings.mockRejectedValue(new Error("settings failed"));
    await renderLoaded();

    fireEvent.click(screen.getByTestId("notes-settings-open"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-settings-dialog")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-settings-save"));
    await waitFor(() => {
      expect(mocks.updateSettings).toHaveBeenCalled();
      expect(
        within(screen.getByTestId("notes-settings-dialog")).getByText(
          "settings failed",
        ),
      ).toBeInTheDocument();
    });
  });
});
