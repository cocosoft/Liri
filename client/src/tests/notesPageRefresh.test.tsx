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

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.listNotes.mockResolvedValue([baseNote]);
  mocks.getNote.mockResolvedValue(baseNote);
  mocks.searchNotes.mockResolvedValue([]);
  mocks.openMarkdown.mockResolvedValue({
    ...baseNote,
    id: "md:external-recent",
    title: "外部最近笔记",
    path: "/tmp/external-recent.md",
    format: "markdown" as const,
    isNote: false,
    scope: "user" as const,
    tags: [],
    updatedAt: "2026-12-24T03:00:00.000Z",
  });
  mocks.listSnapshots.mockResolvedValue([]);
  mocks.listTrash.mockResolvedValue([]);
  mocks.getSettings.mockResolvedValue({
    autoCapture: { enabled: false, useLlm: false, maxNotes: 50 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NotesPage 列表刷新 (#1128)", () => {
  it("最近外部 Markdown 在作用域/标签筛选下不绕过筛选", async () => {
    const external = {
      ...baseNote,
      id: "md:external-recent",
      title: "外部最近笔记",
      path: "/tmp/external-recent.md",
      format: "markdown" as const,
      editable: true,
      isNote: false,
      scope: "user" as const,
      tags: [] as string[],
      updatedAt: "2026-12-24T03:00:00.000Z",
    };
    localStorage.setItem(
      "liri-notes-open-md-paths",
      JSON.stringify([external.path]),
    );
    mocks.listNotes.mockResolvedValue([baseNote]);
    mocks.openMarkdown.mockResolvedValue(external);

    render(<NotesPage />);
    await waitFor(() => {
      expect(
        screen.getByTestId(`notebook-note-${external.id}`),
      ).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ scope: "workspace" });
      expect(
        screen.queryByTestId(`notebook-note-${external.id}`),
      ).not.toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "" },
    });
    await waitFor(() => {
      expect(
        screen.getByTestId(`notebook-note-${external.id}`),
      ).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId("notes-tag-filter"), {
      target: { value: "工作" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ tag: "工作" });
      expect(
        screen.queryByTestId(`notebook-note-${external.id}`),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId(`notebook-note-${baseNote.id}`),
      ).toBeInTheDocument();
    });
  });

  it("切换筛选时旧列表响应晚到不会覆盖最新筛选结果", async () => {
    const workspaceNote = {
      ...baseNote,
      id: "note-ws",
      title: "工作区笔记",
      scope: "workspace" as const,
      tags: ["工作"],
      updatedAt: "2026-12-26T03:00:00.000Z",
    };
    let resolveInitial!: (notes: (typeof baseNote)[]) => void;
    const initialPromise = new Promise<(typeof baseNote)[]>((resolve) => {
      resolveInitial = resolve;
    });
    mocks.listNotes
      .mockImplementationOnce(() => initialPromise)
      .mockResolvedValue([workspaceNote]);
    mocks.getNote.mockResolvedValue(workspaceNote);

    render(<NotesPage />);
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledTimes(1);
    });

    fireEvent.change(screen.getByTestId("notes-scope-filter"), {
      target: { value: "workspace" },
    });
    await waitFor(() => {
      expect(mocks.listNotes).toHaveBeenCalledWith({ scope: "workspace" });
      expect(screen.getByTestId("notebook-note-note-ws")).toBeInTheDocument();
    });

    await act(async () => {
      resolveInitial([baseNote]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      screen.queryByTestId(`notebook-note-${baseNote.id}`),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("notebook-note-note-ws")).toBeInTheDocument();
    expect(mocks.getNote).not.toHaveBeenCalledWith(baseNote.id);
  });
});
