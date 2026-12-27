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

const restoredNote = {
  ...baseNote,
  content: "restored content",
  revision: "rev-2",
};

let resolveTrashRestore: (value: {
  success: boolean;
  notebook: typeof baseNote;
}) => void = () => {};
let resolveSnapshotRestore: (value: typeof baseNote) => void = () => {};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listTrash
    .mockResolvedValueOnce([
      {
        trashId: "trash-1",
        format: "notebook",
        title: "测试笔记",
        originalPath: "C:/notes/note-1.ipynb",
        deletedAt: "2026-12-27T03:00:00.000Z",
      },
    ])
    .mockResolvedValue([]);
  mocks.restoreTrash.mockReturnValue(
    new Promise((resolve) => {
      resolveTrashRestore = resolve;
    }),
  );
  mocks.listSnapshots
    .mockResolvedValueOnce([
      {
        snapshotId: "snap-a",
        title: "快照 A",
        savedAt: 1,
        format: "notebook",
      },
    ])
    .mockResolvedValue([]);
  mocks.restoreSnapshot.mockReturnValue(
    new Promise((resolve) => {
      resolveSnapshotRestore = resolve;
    }),
  );
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("历史/回收站弹窗操作中关闭防护 (#1345)", () => {
  it("回收站恢复请求挂起期间遮罩关闭后异步完成不重新弹出", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "hello content",
      );
    });
    fireEvent.click(screen.getByTestId("notes-trash-open"));
    await waitFor(() => {
      expect(
        screen.getByTestId("notes-trash-restore-trash-1"),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-trash-restore-trash-1"));
    await waitFor(() => {
      expect(mocks.restoreTrash).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByTestId("notes-trash-dialog"));
    expect(screen.queryByTestId("notes-trash-dialog")).not.toBeInTheDocument();

    await act(async () => {
      resolveTrashRestore({ success: true, notebook: restoredNote });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "restored content",
      );
    });
    expect(screen.queryByTestId("notes-trash-dialog")).not.toBeInTheDocument();
  });

  it("历史恢复请求挂起期间关闭后异步完成不重新弹出", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "hello content",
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
      expect(mocks.restoreSnapshot).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(
      screen.queryByTestId("notes-history-dialog"),
    ).not.toBeInTheDocument();

    await act(async () => {
      resolveSnapshotRestore(restoredNote);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "restored content",
      );
    });
    expect(
      screen.queryByTestId("notes-history-dialog"),
    ).not.toBeInTheDocument();
  });
});
