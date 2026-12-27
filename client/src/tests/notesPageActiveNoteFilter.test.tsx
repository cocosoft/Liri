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

const mdNote = {
  id: "md-note",
  title: "Markdown 笔记",
  preview: "md preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "/tmp/md-note.md",
  cellCount: 1,
  editable: true,
  isNote: false,
  format: "markdown" as const,
  revision: "rev-md",
  source: "manual",
  scope: "workspace" as const,
  tags: ["工作"],
  content: "md content",
};

const userNote = {
  ...mdNote,
  id: "user-note",
  title: "用户笔记",
  path: "C:/notes/user.ipynb",
  format: "notebook" as const,
  isNote: true,
  revision: "rev-user",
  source: "manual",
  scope: "user" as const,
  tags: [] as string[],
  content: "user content",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockImplementation((opts?: { scope?: string }) =>
    Promise.resolve(opts?.scope === "user" ? [userNote] : [mdNote, userNote]),
  );
  mocks.getNote.mockImplementation((id: string) =>
    id === userNote.id
      ? new Promise<typeof userNote>(() => {})
      : Promise.resolve(mdNote),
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

describe("筛选隐藏当前 Markdown 笔记状态 (#1303)", () => {
  it("列表隐藏当前 Markdown 笔记后标题仍禁用且移动/重命名按钮仍可见", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "md content",
      );
    });
    const titleInput = screen.getByDisplayValue(
      "Markdown 笔记",
    ) as HTMLInputElement;
    expect(titleInput.disabled).toBe(true);
    expect(screen.getByTestId("notes-move")).toBeInTheDocument();
    expect(screen.getByTestId("notes-rename")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "user" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ scope: "user" });
      expect(
        screen.queryByTestId("notebook-note-md-note"),
      ).not.toBeInTheDocument();
    });

    const titleAfterFilter = screen.getByDisplayValue(
      "Markdown 笔记",
    ) as HTMLInputElement;
    expect(titleAfterFilter.disabled).toBe(true);
    expect(screen.getByTestId("notes-move")).toBeInTheDocument();
    expect(screen.getByTestId("notes-rename")).toBeInTheDocument();
  });
});
