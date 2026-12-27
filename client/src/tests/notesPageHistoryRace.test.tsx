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
  title: "A 笔记",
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
  title: "B 笔记",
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

describe("历史快照面板切换竞态 (#1318)", () => {
  it("切换笔记后旧笔记快照响应晚到不会打开历史面板", async () => {
    let resolveSnapshots!: (snapshots: unknown[]) => void;
    const pendingSnapshots = new Promise<unknown[]>((resolve) => {
      resolveSnapshots = resolve;
    });
    mocks.listSnapshots.mockImplementation((id: string) =>
      id === noteA.id ? pendingSnapshots : Promise.resolve([]),
    );

    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });
    fireEvent.click(screen.getByTestId("notes-history-open"));
    await waitFor(() => {
      expect(mocks.listSnapshots).toHaveBeenCalledWith(noteA.id);
    });

    fireEvent.click(screen.getByTestId(`notebook-note-${noteB.id}`));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "B content",
      );
    });

    await act(async () => {
      resolveSnapshots([
        {
          snapshotId: "snap-a",
          title: "A 快照",
          savedAt: 1,
          format: "notebook",
        },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      screen.queryByTestId("notes-history-dialog"),
    ).not.toBeInTheDocument();
  });

  it("未切换笔记时历史面板正常打开", async () => {
    mocks.listSnapshots.mockResolvedValue([
      {
        snapshotId: "snap-a",
        title: "A 快照",
        savedAt: 1,
        format: "notebook",
      },
    ]);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });
    fireEvent.click(screen.getByTestId("notes-history-open"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-history-dialog")).toBeInTheDocument();
    });
  });
});
