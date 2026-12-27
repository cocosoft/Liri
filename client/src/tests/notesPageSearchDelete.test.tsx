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

import NotesPage from "../components/views/NotesPage";

const noteA = {
  id: "note-a",
  title: "A 标题",
  preview: "A preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "C:/notes/note-a.ipynb",
  cellCount: 1,
  editable: true,
  isNote: true,
  format: "notebook" as const,
  revision: "rev-a",
  source: "manual",
  scope: "workspace" as const,
  tags: ["工作"],
  content: "needle content",
};

const noteC = {
  ...noteA,
  id: "note-c",
  title: "C 命中",
  path: "C:/notes/note-c.ipynb",
  revision: "rev-c",
  content: "needle content C",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValueOnce([noteA]).mockResolvedValue([]);
  mocks.getNote.mockResolvedValue(noteA);
  mocks.searchNotes
    .mockResolvedValueOnce([
      { ...noteA, snippet: "needle content" },
      { ...noteC, snippet: "needle content C" },
    ])
    .mockResolvedValue([]);
  mocks.batchDeleteNotes.mockResolvedValue({
    deleted: [noteA.id],
    failed: [],
  });
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("搜索状态下删除笔记旧命中清除 (#1324)", () => {
  it("搜索命中后删除笔记，列表不再显示已删除笔记", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "needle content",
      );
    });

    fireEvent.change(screen.getByPlaceholderText("搜索笔记..."), {
      target: { value: "needle" },
    });
    await waitFor(() => {
      expect(mocks.searchNotes).toHaveBeenCalledWith(
        "needle",
        undefined,
        undefined,
      );
      expect(
        screen.getByTestId(`notebook-note-${noteC.id}`),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId(`notebook-select-${noteA.id}`),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId(`notebook-select-${noteA.id}`));
    fireEvent.click(screen.getByTestId("notes-batch-delete"));
    await waitFor(() => {
      expect(mocks.batchDeleteNotes).toHaveBeenCalledWith([noteA.id]);
      expect(
        screen.queryByTestId(`notebook-note-${noteA.id}`),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId(`notebook-note-${noteC.id}`),
      ).not.toBeInTheDocument();
    });
  });
});
