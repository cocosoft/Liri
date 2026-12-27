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

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.updateNote.mockResolvedValue({
    ...baseNote,
    content: "updated content",
    revision: "rev-2",
    tags: ["工作", "重要"],
  });
  mocks.createNote.mockResolvedValue(baseNote);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NotesPage", () => {
  it("加载笔记并展示标签与作用域筛选", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notes-tags-input")).toHaveValue("工作");
    });
    expect(screen.getByTestId("notes-scope-filter")).toHaveValue("");
    expect(screen.getByTestId("md-render")).toHaveTextContent("hello content");
    expect(mocks.listNotes).toHaveBeenCalled();
    expect(mocks.getNote).toHaveBeenCalledWith("note-1");
  });

  it("编辑正文与标签保存时携带 expectedRevision 与 tags", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("notebook-notes-content"), {
      target: { value: "updated content" },
    });
    fireEvent.change(screen.getByTestId("notes-tags-input"), {
      target: { value: "工作, 重要" },
    });
    fireEvent.click(screen.getByTestId("notebook-notes-save"));
    await waitFor(() => {
      expect(mocks.updateNote).toHaveBeenCalledWith(
        "note-1",
        expect.objectContaining({
          content: "updated content",
          expectedRevision: "rev-1",
          tags: ["工作", "重要"],
        }),
      );
    });
  });

  it("切换作用域筛选会带 scope 重新拉取列表", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalled();
    });
    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ scope: "workspace" });
    });
  });

  it("勾选笔记后可批量删除并调用 batchDeleteNotes", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.batchDeleteNotes.mockResolvedValue({
      deleted: ["note-1"],
      failed: [],
    });
    mocks.listNotes.mockResolvedValueOnce([baseNote]).mockResolvedValue([]);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-select-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notebook-select-note-1"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-batch-delete")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-batch-delete"));
    await waitFor(() => {
      expect(mocks.batchDeleteNotes).toHaveBeenCalledWith(["note-1"]);
    });
  });

  it("按标签筛选会带 tag 重新拉取列表", async () => {
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("notes-tag-filter"), {
      target: { value: "工作" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ tag: "工作" });
    });
  });

  it("按文件夹筛选列表（子文件夹笔记可单独筛出）", async () => {
    const nested = {
      ...baseNote,
      id: "note-2",
      title: "项目笔记",
      path: "C:/Users/a/.pyapp/data/notebooks/工作/项目/n.md",
      content: "nested content",
    };
    mocks.listNotes.mockResolvedValue([baseNote, nested]);
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-2")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("notes-folder-filter"), {
      target: { value: "工作/项目" },
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notebook-note-note-1"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("notebook-note-note-2")).toBeInTheDocument();
  });

  it("打开自动沉淀设置并保存", async () => {
    mocks.getSettings.mockResolvedValue({
      autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
    });
    mocks.updateSettings.mockImplementation(async (params) => ({
      autoCapture: { enabled: false, useLlm: false, maxNotes: 50, ...params },
    }));
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-settings-open"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-settings-enabled")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-settings-enabled"));
    fireEvent.change(screen.getByTestId("notes-settings-maxnotes"), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByTestId("notes-settings-save"));
    await waitFor(() => {
      expect(mocks.updateSettings).toHaveBeenCalledWith({
        enabled: true,
        useLlm: false,
        maxNotes: 30,
      });
    });
  });

  it("409 冲突展示横幅，点击加载服务器版本恢复服务端内容", async () => {
    const serverNote = {
      ...baseNote,
      content: "server content",
      revision: "rev-9",
    };
    mocks.updateNote.mockRejectedValueOnce(
      new NotebookRequestError("conflict", 409, { notebook: serverNote }),
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("notebook-notes-content"), {
      target: { value: "local edit" },
    });
    fireEvent.click(screen.getByTestId("notebook-notes-save"));
    await waitFor(() => {
      expect(screen.getByTestId("notes-conflict-banner")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-conflict-reload"));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "server content",
      );
    });
  });

  it("移动 Markdown 笔记时弹窗默认值为根相对文件夹", async () => {
    const nested = {
      ...baseNote,
      id: "note-md",
      title: "项目笔记",
      format: "markdown" as const,
      editable: true,
      isNote: false,
      path: "C:/Users/a/.pyapp/data/notebooks/工作/项目/n.md",
      content: "nested content",
    };
    mocks.listNotes.mockResolvedValue([nested]);
    mocks.getNote.mockResolvedValue(nested);
    mocks.moveNote.mockResolvedValue({
      ...nested,
      path: "C:/Users/a/.pyapp/data/notebooks/归档/n.md",
    });
    const promptSpy = vi
      .spyOn(window, "prompt")
      .mockImplementation(
        (_message?: string, defaultValue?: string) => defaultValue ?? null,
      );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notes-move")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-move"));
    await waitFor(() => {
      expect(mocks.moveNote).toHaveBeenCalledWith("note-md", "工作/项目");
    });
    expect(promptSpy).toHaveBeenCalledWith(expect.any(String), "工作/项目");
  });
});
