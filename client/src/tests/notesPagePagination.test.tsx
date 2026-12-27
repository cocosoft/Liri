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
  listNotesPage: vi.fn(),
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

function makeNote(id: string, updatedAt: string) {
  return {
    id,
    title: `笔记 ${id}`,
    preview: `preview ${id}`,
    updatedAt,
    path: `C:/notes/${id}.ipynb`,
    cellCount: 1,
    editable: true,
    isNote: true,
    format: "notebook" as const,
    revision: `rev-${id}`,
    source: "manual",
    scope: "workspace" as const,
    tags: ["工作"],
    content: `content ${id}`,
  };
}

const note1 = makeNote("note-1", "2026-12-27T04:00:00.000Z");
const note2 = makeNote("note-2", "2026-12-27T03:00:00.000Z");
const note3 = makeNote("note-3", "2026-12-27T02:00:00.000Z");
const noteB = makeNote("note-b", "2026-12-27T01:00:00.000Z");

function baseMocks() {
  mocks.listNotes.mockResolvedValue([note1]);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
  mocks.getNote.mockImplementation(async (id: string) => {
    const all = [note1, note2, note3, noteB];
    return all.find((n) => n.id === id) ?? note1;
  });
}

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  baseMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("笔记列表分页/加载更多 (#1391)", () => {
  it("首屏分页请求并加载更多追加去重，达到总数后隐藏入口", async () => {
    mocks.listNotesPage
      .mockResolvedValueOnce({ notebooks: [note1, note2], total: 3 })
      .mockResolvedValueOnce({ notebooks: [note3], total: 3 });
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    expect(mocks.listNotesPage).toHaveBeenCalledWith({
      limit: 50,
      offset: 0,
    });
    const status = screen.getByTestId("notes-pagination-status");
    expect(status.textContent).toContain("2");
    expect(status.textContent).toContain("3");
    const loadMore = screen.getByTestId("notes-load-more");
    fireEvent.click(loadMore);

    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        limit: 50,
        offset: 2,
      });
      expect(screen.getByTestId("notebook-note-note-3")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("notes-load-more")).not.toBeInTheDocument();
    });
    expect(mocks.listNotes).not.toHaveBeenCalled();
  });

  it("筛选切换重置分页，旧加载更多响应被丢弃", async () => {
    let resolveStale: (value: {
      notebooks: (typeof note3)[];
      total: number;
    }) => void = () => {};
    mocks.listNotesPage.mockImplementation(
      (params?: { scope?: string; offset?: number }) => {
        if (params?.scope === "workspace") {
          return Promise.resolve({ notebooks: [noteB], total: 1 });
        }
        if (params?.offset && params.offset > 0) {
          return new Promise((resolve) => {
            resolveStale = resolve;
          });
        }
        return Promise.resolve({ notebooks: [note1, note2], total: 3 });
      },
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-load-more"));
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        limit: 50,
        offset: 2,
      });
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        scope: "workspace",
        limit: 50,
        offset: 0,
      });
      expect(screen.getByTestId("notebook-note-note-b")).toBeInTheDocument();
    });
    expect(
      screen.queryByTestId("notebook-note-note-1"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("notes-load-more")).not.toBeInTheDocument();

    await act(async () => {
      resolveStale({ notebooks: [note3], total: 3 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notebook-note-note-3"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("notebook-note-note-b")).toBeInTheDocument();
    });
  });

  it("旧加载更多挂起时切换筛选，新列表仍可加载更多且旧响应被丢弃", async () => {
    const noteC = makeNote("note-c", "2026-12-27T00:00:00.000Z");
    let resolveOld: (value: {
      notebooks: (typeof note3)[];
      total: number;
    }) => void = () => {};
    mocks.listNotesPage.mockImplementation(
      (params?: { scope?: string; offset?: number }) => {
        if (params?.scope === "workspace") {
          if (params.offset === 1) {
            return Promise.resolve({ notebooks: [noteC], total: 3 });
          }
          return Promise.resolve({ notebooks: [noteB], total: 3 });
        }
        if (params?.offset && params.offset > 0) {
          return new Promise((resolve) => {
            resolveOld = resolve;
          });
        }
        return Promise.resolve({ notebooks: [note1, note2], total: 3 });
      },
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-load-more"));
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        limit: 50,
        offset: 2,
      });
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-b")).toBeInTheDocument();
    });
    const loadMore = screen.getByTestId("notes-load-more");
    expect(loadMore).toBeEnabled();
    fireEvent.click(loadMore);
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        scope: "workspace",
        limit: 50,
        offset: 1,
      });
      expect(screen.getByTestId("notebook-note-note-c")).toBeInTheDocument();
    });

    await act(async () => {
      resolveOld({ notebooks: [note3], total: 3 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notebook-note-note-3"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("notebook-note-note-b")).toBeInTheDocument();
      expect(screen.getByTestId("notebook-note-note-c")).toBeInTheDocument();
    });
  });

  it("加载更多挂起时打开外部 MD，新列表加载更多不被旧状态卡住", async () => {
    const noteOld = makeNote("note-old", "2026-12-27T00:00:00.000Z");
    const externalDetail = {
      ...makeNote("md:external", "2026-12-27T05:00:00.000Z"),
      id: "md:external",
      title: "外部笔记",
      path: "/tmp/external.md",
      format: "markdown" as const,
      isNote: false,
      cellCount: 0,
      editable: true,
      scope: "user" as const,
      tags: [] as string[],
      content: "external content",
      revision: "rev-external",
    };
    mocks.openMarkdown.mockResolvedValue(externalDetail);
    let loadMoreCalls = 0;
    let resolveOld: (value: {
      notebooks: (typeof noteOld)[];
      total: number;
    }) => void = () => {};
    mocks.listNotesPage.mockImplementation(
      (params?: { limit?: number; offset?: number }) => {
        if (params?.offset && params.offset > 0) {
          loadMoreCalls += 1;
          if (loadMoreCalls === 1) {
            return new Promise((resolve) => {
              resolveOld = resolve;
            });
          }
          return Promise.resolve({ notebooks: [note3], total: 3 });
        }
        return Promise.resolve({ notebooks: [note1, note2], total: 3 });
      },
    );
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-load-more"));
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        limit: 50,
        offset: 2,
      });
    });

    fireEvent.click(screen.getByTestId("notes-open-md"));
    fireEvent.change(screen.getByTestId("notes-open-md-path"), {
      target: { value: "/tmp/external.md" },
    });
    fireEvent.click(screen.getByTestId("notes-open-md-confirm"));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "external content",
      );
    });
    const loadMore = screen.getByTestId("notes-load-more");
    expect(loadMore).toBeEnabled();
    fireEvent.click(loadMore);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-3")).toBeInTheDocument();
    });
    expect(loadMoreCalls).toBe(2);

    await act(async () => {
      resolveOld({ notebooks: [noteOld], total: 4 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("notebook-note-note-old"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("notebook-note-note-3")).toBeInTheDocument();
    });
  });

  it("使用后端 facets 展示未加载页的标签/文件夹筛选项", async () => {
    mocks.listNotesPage.mockResolvedValue({
      notebooks: [note1],
      total: 2,
      facets: {
        tags: ["工作", "未加载标签"],
        folders: ["未加载目录"],
      },
    });
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    const tagOptions = Array.from(
      (screen.getByTestId("notes-tag-filter") as HTMLSelectElement).options,
    ).map((option) => option.value);
    expect(tagOptions).toContain("未加载标签");
    const folderOptions = Array.from(
      (screen.getByTestId("notes-folder-filter") as HTMLSelectElement).options,
    ).map((option) => option.value);
    expect(folderOptions).toContain("未加载目录");
  });

  it("刷新按钮保留已加载页数，当前页外选中笔记不消失", async () => {
    const many = Array.from({ length: 51 }, (_, index) =>
      makeNote(
        `note-${index + 1}`,
        new Date(
          Date.UTC(2026, 11, 27, 4, 0, 0) - index * 60_000,
        ).toISOString(),
      ),
    );
    mocks.listNotesPage.mockImplementation(
      (params?: { limit?: number; offset?: number }) => {
        const offset = params?.offset ?? 0;
        const limit = params?.limit ?? 50;
        return Promise.resolve({
          notebooks: many.slice(offset, offset + limit),
          total: many.length,
        });
      },
    );
    mocks.getNote.mockImplementation(async (id: string) => {
      return many.find((note) => note.id === id) ?? many[0];
    });
    render(<NotesPage />);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notes-load-more"));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-note-note-51")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("notebook-note-note-51"));
    await waitFor(() => {
      expect(screen.getByTestId("notebook-notes-content")).toHaveValue(
        "content note-51",
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      expect(mocks.listNotesPage).toHaveBeenCalledWith({
        limit: 51,
        offset: 0,
      });
      expect(screen.getByTestId("notebook-note-note-51")).toBeInTheDocument();
    });
  });
});
