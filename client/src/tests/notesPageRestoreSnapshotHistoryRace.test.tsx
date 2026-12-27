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

let resolveSecondSnapshots: (snapshots: unknown[]) => void = () => {};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([noteA, noteB]);
  mocks.getNote.mockImplementation((id: string) =>
    Promise.resolve(id === noteB.id ? noteB : noteA),
  );
  mocks.searchNotes.mockResolvedValue([]);
  mocks.restoreSnapshot.mockResolvedValue({
    ...noteA,
    content: "restored A content",
    revision: "rev-a2",
  });

  let listCallsForA = 0;
  const secondSnapshots = new Promise<unknown[]>((resolve) => {
    resolveSecondSnapshots = resolve;
  });
  mocks.listSnapshots.mockImplementation((id: string) => {
    if (id !== noteA.id) return Promise.resolve([]);
    listCallsForA += 1;
    if (listCallsForA === 1) {
      return Promise.resolve([
        {
          snapshotId: "snap-a",
          title: "A 快照",
          savedAt: 1,
          format: "notebook",
        },
      ]);
    }
    return secondSnapshots;
  });
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("恢复快照后历史面板刷新竞态 (#1325)", () => {
  it("恢复后关闭面板并切换笔记，旧快照刷新不会重开历史面板", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "A content",
      );
    });

    fireEvent.click(screen.getByTestId("notes-history-open"));
    await waitFor(() => {
      expect(
        screen.getByTestId("notes-history-restore-snap-a"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-history-restore-snap-a"));
    await waitFor(() => {
      expect(mocks.restoreSnapshot).toHaveBeenCalledWith(noteA.id, "snap-a");
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "restored A content",
      );
      expect(mocks.listSnapshots).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByTestId("notes-history-dialog"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("notes-history-dialog"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId(`notebook-note-${noteB.id}`));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "B content",
      );
    });

    await act(async () => {
      resolveSecondSnapshots([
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
});
