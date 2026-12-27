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
  title: "A 笔记",
  preview: "A preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "C:/data/notebooks/a.ipynb",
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
  title: "B 笔记",
  path: "C:/data/notebooks/b.ipynb",
  revision: "rev-b",
  content: "B content",
  updatedAt: "2026-12-24T03:00:00.000Z",
  tags: ["生活"],
};

let noteADeleted = false;

beforeEach(() => {
  localStorage.clear();
  noteADeleted = false;
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockImplementation((opts?: { tag?: string }) => {
    if (noteADeleted) {
      return Promise.resolve(opts?.tag ? [] : [noteB]);
    }
    if (opts?.tag === "工作") return Promise.resolve([noteA]);
    return Promise.resolve([noteA, noteB]);
  });
  mocks.getNote.mockImplementation((id: string) =>
    Promise.resolve(id === noteB.id ? noteB : noteA),
  );
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.batchDeleteNotes.mockImplementation(async () => {
    noteADeleted = true;
    return { deleted: [noteA.id], failed: [] };
  });
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("标签筛选残留自动重置 (#1342)", () => {
  it("标签最后一条笔记删除后自动重置筛选并显示其余笔记", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });

    fireEvent.change(screen.getByTestId("notes-tag-filter"), {
      target: { value: "工作" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ tag: "工作" });
      expect(
        screen.queryByTestId(`notebook-note-${noteB.id}`),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });

    fireEvent.click(screen.getByTestId(`notebook-select-${noteA.id}`));
    fireEvent.click(screen.getByTestId("notes-batch-delete"));

    await waitFor(() => {
      expect(mocks.batchDeleteNotes).toHaveBeenCalledWith([noteA.id]);
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "B content",
      );
      expect(
        screen.getByTestId(`notebook-note-${noteB.id}`),
      ).toBeInTheDocument();
    });
    expect(
      (screen.getByTestId("notes-tag-filter") as HTMLSelectElement).value,
    ).toBe("");
  });
});
