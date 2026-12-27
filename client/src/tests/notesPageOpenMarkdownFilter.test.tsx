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

const baseNote = {
  id: "note-base",
  title: "工作区笔记",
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

const externalNote = {
  ...baseNote,
  id: "md:external-user",
  title: "外部用户笔记",
  path: "/tmp/external-user.md",
  format: "markdown" as const,
  isNote: false,
  scope: "user" as const,
  tags: [] as string[],
  updatedAt: "2026-12-24T03:00:00.000Z",
  content: "external content",
};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.openMarkdown.mockResolvedValue(externalNote);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("外部 Markdown 筛选一致性 (#1304)", () => {
  it("作用域筛选下显式打开不匹配的外部 MD 不在列表出现，清除筛选后出现", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "base content",
      );
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ scope: "workspace" });
    });

    fireEvent.click(screen.getByTestId("notes-open-md"));
    fireEvent.change(screen.getByTestId("notes-open-md-path"), {
      target: { value: "/tmp/external-user.md" },
    });
    fireEvent.click(screen.getByTestId("notes-open-md-confirm"));

    await waitFor(() => {
      expect(mocks.openMarkdown).toHaveBeenCalledWith("/tmp/external-user.md");
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "external content",
      );
    });
    expect(
      screen.queryByTestId(`notebook-note-${externalNote.id}`),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "" },
    });
    await waitFor(() => {
      expect(
        screen.getByTestId(`notebook-note-${externalNote.id}`),
      ).toBeInTheDocument();
    });
  });
});
