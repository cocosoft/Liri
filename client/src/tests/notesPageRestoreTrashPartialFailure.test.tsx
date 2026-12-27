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

const otherNote = {
  id: "note-other",
  title: "另一条笔记",
  preview: "other preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "C:/notes/other.ipynb",
  cellCount: 1,
  editable: true,
  isNote: true,
  format: "notebook" as const,
  revision: "rev-other",
  source: "manual",
  scope: "workspace" as const,
  tags: ["工作"],
  content: "other content",
};

const restoredNote = {
  ...otherNote,
  id: "note-restored",
  title: "恢复的笔记",
  path: "C:/notes/restored.ipynb",
  revision: "rev-restored",
  content: "restored content",
  updatedAt: "2026-12-20T03:00:00.000Z",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([otherNote]);
  mocks.getNote.mockResolvedValue(otherNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash
    .mockResolvedValueOnce([
      {
        trashId: "trash-1",
        format: "notebook",
        title: "恢复的笔记",
        originalPath: "C:/notes/restored.ipynb",
        deletedAt: "2026-12-27T03:00:00.000Z",
      },
    ])
    .mockRejectedValueOnce(new Error("list trash failed"));
  mocks.restoreTrash.mockResolvedValue({
    success: true,
    notebook: restoredNote,
  });
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("回收站恢复后列表刷新失败容错 (#1332)", () => {
  it("listTrash 失败不阻断恢复笔记打开与列表更新", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "other content",
      );
    });

    fireEvent.click(screen.getByTestId("notes-trash-open"));
    await waitFor(() => {
      expect(
        screen.getByTestId("notes-trash-restore-trash-1"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-trash-restore-trash-1"));

    await waitFor(() => {
      expect(mocks.restoreTrash).toHaveBeenCalledWith("trash-1");
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "restored content",
      );
      expect(
        screen.getByTestId(`notebook-note-${restoredNote.id}`),
      ).toBeInTheDocument();
    });
    expect(mocks.handleClientError).toHaveBeenCalled();
  });
});
