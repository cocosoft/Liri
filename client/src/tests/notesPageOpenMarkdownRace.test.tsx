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

const baseNote = {
  id: "note-base",
  title: "基础笔记",
  preview: "base preview",
  updatedAt: "2026-12-25T03:00:00.000Z",
  path: "C:/notes/base.ipynb",
  cellCount: 1,
  editable: true,
  isNote: true,
  format: "notebook" as const,
  revision: "rev-base",
  source: "manual",
  scope: "workspace" as const,
  tags: ["工作"],
  content: "base content",
};

const oldNote = {
  ...baseNote,
  id: "md:old",
  title: "旧外部笔记",
  path: "/tmp/old.md",
  format: "markdown" as const,
  isNote: false,
  scope: "user" as const,
  tags: [] as string[],
  content: "old external content",
  updatedAt: "2026-12-20T03:00:00.000Z",
};

const newNote = {
  ...oldNote,
  id: "md:new",
  title: "新外部笔记",
  path: "/tmp/new.md",
  content: "new external content",
  updatedAt: "2026-12-26T03:00:00.000Z",
};

let resolveOldNote: (note: typeof oldNote) => void = () => {};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  localStorage.setItem(
    "liri-notes-open-md-paths",
    JSON.stringify(["/tmp/old.md"]),
  );
  const oldPromise = new Promise<typeof oldNote>((resolve) => {
    resolveOldNote = resolve;
  });
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.openMarkdown.mockImplementation((path: string) =>
    path === "/tmp/old.md" ? oldPromise : Promise.resolve(newNote),
  );
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("打开外部 Markdown 与列表刷新竞态 (#1317)", () => {
  it("旧列表刷新晚到不会覆盖刚打开的外部 Markdown", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(mocks.openMarkdown).toHaveBeenCalledWith("/tmp/old.md");
    });

    fireEvent.click(screen.getByTestId("notes-open-md"));
    fireEvent.change(screen.getByTestId("notes-open-md-path"), {
      target: { value: "/tmp/new.md" },
    });
    fireEvent.click(screen.getByTestId("notes-open-md-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "new external content",
      );
      expect(
        screen.getByTestId(`notebook-note-${newNote.id}`),
      ).toBeInTheDocument();
    });

    await act(async () => {
      resolveOldNote(oldNote);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      screen.getByTestId(`notebook-note-${newNote.id}`),
    ).toBeInTheDocument();
    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "new external content",
    );
  });
});
