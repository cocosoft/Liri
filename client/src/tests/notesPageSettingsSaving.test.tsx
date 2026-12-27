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

let resolveUpdate: (settings: {
  autoCapture: { enabled: boolean; useLlm: boolean; maxNotes: number };
}) => void = () => {};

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
  mocks.updateSettings.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveUpdate = resolve;
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("设置弹窗保存中关闭防护 (#1331)", () => {
  it("保存中点击遮罩与关闭按钮不关闭弹窗，保存完成后关闭", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "hello content",
      );
    });

    fireEvent.click(screen.getByTestId("notes-settings-open"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-settings-dialog")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("notes-settings-save"));
    await waitFor(() => {
      expect(mocks.updateSettings).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId("notes-settings-dialog"));
    expect(screen.getByTestId("notes-settings-dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.getByTestId("notes-settings-dialog")).toBeInTheDocument();

    await act(async () => {
      resolveUpdate({
        autoCapture: { enabled: true, useLlm: true, maxNotes: 10 },
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notes-settings-dialog"),
      ).not.toBeInTheDocument();
    });
  });
});
