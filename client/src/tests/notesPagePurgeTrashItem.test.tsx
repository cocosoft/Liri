import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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

const trashItem = (id: string, title: string) => ({
  trashId: id,
  format: "notebook",
  title,
  originalPath: `C:/notes/${id}.ipynb`,
  deletedAt: "2026-12-27T03:00:00.000Z",
});

let resolvePurge: () => void = () => {};

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([
    trashItem("trash-1", "待清理一"),
    trashItem("trash-2", "待清理二"),
  ]);
  mocks.purgeTrash.mockReturnValue(
    new Promise<void>((resolve) => {
      resolvePurge = resolve;
    }),
  );
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function openTrash() {
  render(<NotesPage />);
  await waitFor(() => {
    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "hello content",
    );
  });
  fireEvent.click(screen.getByTestId("notes-trash-open"));
  await waitFor(() => {
    expect(screen.getByTestId("notes-trash-purge-trash-1")).toBeInTheDocument();
  });
}

describe("回收站单条永久删除 (#1702)", () => {
  it("确认后调用 purgeTrash(trashId)，成功只移除该项", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await openTrash();
    fireEvent.click(screen.getByTestId("notes-trash-purge-trash-1"));
    expect(mocks.purgeTrash).toHaveBeenCalledWith("trash-1");
    await act(async () => {
      resolvePurge();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notes-trash-purge-trash-1"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("notes-trash-purge-trash-2")).toBeInTheDocument();
  });

  it("失败时保留条目并在弹窗内显示错误", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.purgeTrash.mockRejectedValueOnce(new Error("删除失败"));
    await openTrash();
    fireEvent.click(screen.getByTestId("notes-trash-purge-trash-1"));
    await waitFor(() => {
      expect(
        within(screen.getByTestId("notes-trash-dialog")).getByText(/删除失败/),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("notes-trash-purge-trash-1")).toBeInTheDocument();
  });

  it("请求挂起时关闭弹窗，完成后不重开", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await openTrash();
    fireEvent.click(screen.getByTestId("notes-trash-purge-trash-1"));
    fireEvent.click(screen.getByTestId("notes-trash-dialog"));
    expect(screen.queryByTestId("notes-trash-dialog")).not.toBeInTheDocument();
    await act(async () => {
      resolvePurge();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notes-trash-dialog"),
      ).not.toBeInTheDocument();
    });
  });

  it("取消确认时不调用 purgeTrash", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    await openTrash();
    fireEvent.click(screen.getByTestId("notes-trash-purge-trash-1"));
    expect(mocks.purgeTrash).not.toHaveBeenCalled();
  });
});
