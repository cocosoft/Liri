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

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.createNote.mockImplementation(
    async (payload: { title: string; content: string }) => ({
      ...baseNote,
      id: "note-new",
      title: payload.title,
      content: payload.content,
      revision: "rev-new",
    }),
  );
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function saveNewNote(content: string): Promise<string> {
  render(<NotesPage />);
  await waitFor(() => {
    expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
      "hello content",
    );
  });
  fireEvent.click(screen.getByTestId("notebook-notes-new"));
  await waitFor(() => {
    expect(screen.getByTestId("notebook-notes-content")).toHaveValue("");
  });
  fireEvent.change(screen.getByTestId("notebook-notes-content"), {
    target: { value: content },
  });
  fireEvent.click(screen.getByTestId("notebook-notes-save"));
  await waitFor(() => {
    expect(mocks.createNote).toHaveBeenCalledTimes(1);
  });
  return (mocks.createNote.mock.calls[0][0] as { title: string }).title;
}

describe("新建笔记推导标题保留连字符 (#1647)", () => {
  it("日期首行中的连字符保留", async () => {
    expect(await saveNewNote("2026-12-28 计划")).toBe("2026-12-28 计划");
  });

  it("行首 Markdown 列表标记仍被移除", async () => {
    expect(await saveNewNote("- TODO 事项")).toBe("TODO 事项");
  });
});
