import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const MD_RECENT_KEY = "liri-notes-open-md-paths";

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
import { NotebookRequestError } from "../services/notebookService";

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

const externalNote = {
  ...baseNote,
  id: "md:ok",
  title: "外部笔记",
  preview: "external",
  updatedAt: "2026-12-27T05:00:00.000Z",
  path: "/tmp/ok.md",
  format: "markdown" as const,
  isNote: false,
  cellCount: 0,
  scope: "user" as const,
  tags: [] as string[],
  content: "external content",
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
  mocks.openMarkdown.mockImplementation(async (path: string) => {
    if (path === "/tmp/ok.md") return externalNote;
    throw new Error("Not found");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("最近打开 Markdown 失效路径清理 (#1474)", () => {
  it("清理失败/非法条目，保留有效路径与外部笔记", async () => {
    localStorage.setItem(
      MD_RECENT_KEY,
      JSON.stringify(["/tmp/missing.md", "/tmp/ok.md", 123]),
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-md:ok")).toBeInTheDocument();
    });
    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem(MD_RECENT_KEY) ?? "[]",
      ) as unknown;
      expect(stored).toEqual(["/tmp/ok.md"]);
    });
    expect(mocks.openMarkdown).toHaveBeenCalledWith("/tmp/missing.md");
    expect(mocks.openMarkdown).toHaveBeenCalledWith("/tmp/ok.md");
  });

  it("临时性错误保留最近路径，仅清理明确 404 失效路径", async () => {
    mocks.openMarkdown.mockImplementation(async (path: string) => {
      if (path === "/tmp/ok.md") return externalNote;
      if (path === "/tmp/gone.md") {
        throw new NotebookRequestError("Not found", 404);
      }
      if (path === "/tmp/flaky.md") {
        throw new NotebookRequestError("Network error", 0);
      }
      throw new Error("unexpected");
    });
    localStorage.setItem(
      MD_RECENT_KEY,
      JSON.stringify(["/tmp/gone.md", "/tmp/ok.md", "/tmp/flaky.md"]),
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-md:ok")).toBeInTheDocument();
    });
    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem(MD_RECENT_KEY) ?? "[]",
      ) as unknown;
      expect(stored).toEqual(["/tmp/ok.md", "/tmp/flaky.md"]);
    });
  });
});
