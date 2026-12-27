import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  notebook: {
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
  },
  saveFromChat: vi.fn(),
  toastInfo: vi.fn(),
  handleClientError: vi.fn(),
}));

vi.mock("../services/notebookService", () => ({
  notebookService: mocks.notebook,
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
vi.mock("../services/knowledgeService", () => ({
  knowledgeService: { saveFromChat: mocks.saveFromChat },
}));
vi.mock("../components/ChatArea/MarkdownRenderer", () => ({
  default: ({ content }: { content: string }) => (
    <div data-testid="md-render">{content}</div>
  ),
}));
vi.mock("../stores/toastStore", () => ({ toastInfo: mocks.toastInfo }));
vi.mock("@/utils/handleError", () => ({
  handleClientError: mocks.handleClientError,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

import NotesPage from "../components/views/NotesPage";
import QuickNoteModal from "../components/common/QuickNoteModal";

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
  for (const fn of Object.values(mocks.notebook)) fn.mockReset();
  mocks.saveFromChat.mockReset();
  mocks.toastInfo.mockReset();
  mocks.handleClientError.mockReset();
  mocks.notebook.listNotes.mockResolvedValue([baseNote]);
  mocks.notebook.getNote.mockResolvedValue(baseNote);
  mocks.notebook.searchNotes.mockResolvedValue([]);
  mocks.notebook.listSnapshots.mockResolvedValue([]);
  mocks.notebook.listTrash.mockResolvedValue([]);
  mocks.notebook.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
  mocks.notebook.createNote.mockImplementation(
    async (payload: { title: string; content: string }) => ({
      ...baseNote,
      id: "note-new",
      title: payload.title,
      content: payload.content,
      revision: "rev-new",
    }),
  );
  mocks.saveFromChat.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("推导标题保留下划线 (#1665)", () => {
  it("NotesPage 新建笔记保留 API_v2 下划线", async () => {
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
      target: { value: "API_v2 文档" },
    });
    fireEvent.click(screen.getByTestId("notebook-notes-save"));
    await waitFor(() => {
      expect(mocks.notebook.createNote).toHaveBeenCalledTimes(1);
    });
    const payload = mocks.notebook.createNote.mock.calls[0][0] as {
      title: string;
    };
    expect(payload.title).toBe("API_v2 文档");
  });

  it("QuickNoteModal 保留 release_notes 下划线", async () => {
    const { container } = render(<QuickNoteModal open onClose={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.change(textarea, {
      target: { value: "release_notes 计划" },
    });
    const buttons = screen.getAllByRole("button");
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => {
      expect(mocks.saveFromChat).toHaveBeenCalledTimes(1);
    });
    const payload = mocks.saveFromChat.mock.calls[0][0] as { title: string };
    expect(payload.title).toBe("release_notes 计划");
  });
});
