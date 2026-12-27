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
  content: "A content",
};

const noteB = {
  ...noteA,
  id: "note-b",
  title: "B 标题",
  path: "C:/notes/note-b.ipynb",
  revision: "rev-b",
  content: "B content",
  updatedAt: "2026-12-24T03:00:00.000Z",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([noteA, noteB]);
  mocks.getNote.mockImplementation((id: string) =>
    Promise.resolve(id === noteB.id ? noteB : noteA),
  );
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

describe("批量删除部分失败保留选择 (#1290)", () => {
  it("部分失败仅移除成功项，失败项保持选中并提示错误", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.batchDeleteNotes.mockResolvedValue({
      deleted: [noteA.id],
      failed: [{ id: noteB.id, message: "locked" }],
    });

    render(<NotesPage />);
    await waitFor(() => {
      expect(
        screen.getByTestId(`notebook-select-${noteA.id}`),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId(`notebook-select-${noteA.id}`));
    fireEvent.click(screen.getByTestId(`notebook-select-${noteB.id}`));
    fireEvent.click(screen.getByTestId("notes-batch-delete"));

    await waitFor(() => {
      expect(mocks.batchDeleteNotes).toHaveBeenCalledWith([noteA.id, noteB.id]);
      expect(screen.getByText(/locked/)).toBeInTheDocument();
    });
    const checkboxA = screen.getByTestId(
      `notebook-select-${noteA.id}`,
    ) as HTMLInputElement;
    const checkboxB = screen.getByTestId(
      `notebook-select-${noteB.id}`,
    ) as HTMLInputElement;
    expect(checkboxA.checked).toBe(false);
    expect(checkboxB.checked).toBe(true);
  });
});
