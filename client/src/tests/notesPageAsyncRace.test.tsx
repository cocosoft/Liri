import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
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
  preview: "B preview",
  path: "C:/notes/note-b.ipynb",
  revision: "rev-b",
  content: "B content",
  updatedAt: "2026-12-24T03:00:00.000Z",
};

const mdA = {
  ...noteA,
  id: "note-md-a",
  title: "A 文档",
  path: "C:/notes/note-md-a.md",
  format: "markdown" as const,
  isNote: false,
  content: "A markdown content",
  updatedAt: "2026-12-26T03:00:00.000Z",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([noteA, noteB]);
  mocks.getNote.mockImplementation((id: string) =>
    Promise.resolve(id === noteB.id ? noteB : id === mdA.id ? mdA : noteA),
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

describe("NotesPage 异步操作切换竞态 (#1208)", () => {
  it("保存 A 期间切换到 B，A 的响应不覆盖 B 编辑器", async () => {
    let resolveUpdate!: (value: typeof noteA) => void;
    const updatePromise = new Promise<typeof noteA>((resolve) => {
      resolveUpdate = resolve;
    });
    mocks.updateNote.mockReturnValueOnce(updatePromise);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });
    fireEvent.change(screen.getByTestId("notebook-notes-content"), {
      target: { value: "edited A" },
    });
    fireEvent.click(screen.getByTestId("notebook-notes-save"));
    await waitFor(() => {
      expect(mocks.updateNote).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId(`notebook-note-${noteB.id}`));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "B content",
      );
    });
    await act(async () => {
      resolveUpdate({ ...noteA, content: "edited A", revision: "rev-a2" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "B content",
    );
    expect(screen.getByDisplayValue("B 标题")).toBeInTheDocument();
    expect(
      screen.queryByTestId("notes-conflict-banner"),
    ).not.toBeInTheDocument();
  });

  it("重命名 A 期间切换到 B，A 的响应不覆盖 B 编辑器", async () => {
    let resolveRename!: (value: typeof mdA) => void;
    const renamePromise = new Promise<typeof mdA>((resolve) => {
      resolveRename = resolve;
    });
    mocks.listNotes.mockResolvedValue([mdA, noteB]);
    mocks.getNote.mockImplementation((id: string) =>
      Promise.resolve(id === noteB.id ? noteB : mdA),
    );
    mocks.renameNote.mockReturnValueOnce(renamePromise);
    vi.spyOn(window, "prompt").mockReturnValue("renamed-a");

    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId(`notebook-note-${mdA.id}`)).toBeInTheDocument();
      expect(screen.getByTestId("notes-rename")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-rename"));
    await waitFor(() => {
      expect(mocks.renameNote).toHaveBeenCalledWith(mdA.id, "renamed-a");
    });

    fireEvent.click(screen.getByTestId(`notebook-note-${noteB.id}`));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "B content",
      );
    });
    await act(async () => {
      resolveRename({
        ...mdA,
        title: "renamed-a",
        path: "C:/notes/renamed-a.md",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "B content",
    );
    expect(screen.getByDisplayValue("B 标题")).toBeInTheDocument();
  });
});
