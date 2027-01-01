// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CenterPanel 交互回归测试：四态渲染、缩放控制、错误重试/下载失败提示、拖放选中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const downloadMock = vi.hoisted(() => vi.fn());
vi.mock("../officeDownload", () => ({
  downloadOfficeDoc: downloadMock,
  exportOfficeDoc: vi.fn().mockResolvedValue({ ok: true }),
  printOfficeDoc: vi.fn().mockResolvedValue({ ok: true }),
  getOfficeExportFormats: () => ["pdf", "png", "docx", "txt"],
}));
const openLocalFileMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/fileOpenService", () => ({
  openLocalFile: openLocalFileMock,
}));

vi.mock("../renderers/DocxRenderer", () => ({
  DocxRenderer: ({ source }: { source?: unknown }) => (
    <div data-testid="docx-preview" data-has-source={source ? "1" : "0"} />
  ),
}));

vi.mock("../renderers/GenericFileRenderer", () => ({
  GenericFileRenderer: ({
    file,
    contentZoom,
  }: {
    file: { name: string };
    contentZoom?: number;
  }) => (
    <div data-testid="generic-preview" data-zoom={String(contentZoom ?? "")}>
      {file.name}
    </div>
  ),
}));

import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { officeApi } from "../../../../services/officeApi";
import { CenterPanel } from "../CenterPanel";

function file(name: string, size = 2048): FileInfo {
  return { id: name, name, size, mtime: 1000, path: `/docs/${name}` };
}

describe("CenterPanel 渲染/缩放/错误处理", () => {
  beforeEach(() => {
    downloadMock.mockReset();
    openLocalFileMock.mockReset();
    useOfficeStore.setState({
      fileList: [file("note.txt"), file("old.doc")],
      selectedFile: null,
      previewState: "idle",
      previewError: null,
      previewZoom: 100,
      editSessions: {},
      generationStatus: { active: false },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("刷新预览：清除缓存、刷新文件列表并回到 loading", async () => {
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const originalRefresh = useOfficeStore.getState().refreshFileList;
    try {
      useOfficeStore.setState({
        selectedFile: file("note.txt"),
        previewState: "success",
        previewCache: {
          "note.txt": { html: "<p>old</p>", timestamp: 1, mtime: 1000 },
        },
        refreshFileList: refreshSpy,
      });
      render(<CenterPanel />);

      fireEvent.click(screen.getByRole("button", { name: "刷新预览" }));
      await waitFor(() => expect(refreshSpy).toHaveBeenCalledTimes(1));
      expect(useOfficeStore.getState().previewCache["note.txt"]).toBeUndefined();
      expect(useOfficeStore.getState().previewState).toBe("loading");
    } finally {
      useOfficeStore.setState({
        refreshFileList: originalRefresh,
        previewCache: {},
      });
    }
  });

  it("外部文件 mtime 变化时展示变更条，点击重新加载后消失", async () => {
    const refreshSpy = vi.fn(async () => {
      useOfficeStore.setState((state) => ({
        fileList: state.fileList.map((item) =>
          item.id === "note.txt" ? { ...item, mtime: 2000 } : item,
        ),
        selectedFile: state.selectedFile
          ? { ...state.selectedFile, mtime: 2000 }
          : null,
      }));
    });
    const originalRefresh = useOfficeStore.getState().refreshFileList;
    try {
      useOfficeStore.setState({
        selectedFile: file("note.txt"),
        previewState: "success",
        refreshFileList: refreshSpy,
      });
      render(<CenterPanel />);
      expect(screen.queryByTestId("preview-stale-banner")).toBeNull();

      window.dispatchEvent(new Event("focus"));
      await waitFor(() =>
        expect(screen.getByTestId("preview-stale-banner")).toBeInTheDocument(),
      );
      expect(refreshSpy).toHaveBeenCalled();

      fireEvent.click(screen.getByTestId("preview-reload-changed"));
      await waitFor(() =>
        expect(screen.queryByTestId("preview-stale-banner")).toBeNull(),
      );
    } finally {
      useOfficeStore.setState({ refreshFileList: originalRefresh });
    }
  });

  it("活动草稿外部变化：提前标记冲突，保留草稿预览并允许另存副本", async () => {
    const refreshSpy = vi.fn(async () => {
      useOfficeStore.setState((state) => ({
        fileList: state.fileList.map((item) =>
          item.id === "report.docx" ? { ...item, mtime: 2000 } : item,
        ),
        selectedFile: state.selectedFile
          ? { ...state.selectedFile, mtime: 2000 }
          : null,
      }));
    });
    const conflictSession = {
      id: "sess-1",
      filePath: "/docs/report.docx",
      fileName: "report.docx",
      format: "docx" as const,
      draftPath: "/output/.office-drafts/sess-1/report.docx",
      draftRelativePath: ".office-drafts/sess-1/report.docx",
      revision: 1,
      status: "conflict" as const,
      createdAt: 1,
      updatedAt: 2,
      operations: [],
    };
    const refreshSession = vi.fn(async (fileId: string) => {
      useOfficeStore.setState((state) => {
        const current = state.editSessions[fileId];
        return current
          ? { editSessions: { ...state.editSessions, [fileId]: conflictSession } }
          : state;
      });
      return conflictSession;
    });
    const discard = vi.fn().mockResolvedValue({ ok: true });
    const ensureSession = vi.fn().mockResolvedValue(null);
    const originalRefresh = useOfficeStore.getState().refreshFileList;
    const originalRefreshSession = useOfficeStore.getState().refreshEditSession;
    const originalDiscard = useOfficeStore.getState().discardEditSession;
    const originalEnsure = useOfficeStore.getState().ensureEditSession;
    try {
      useOfficeStore.setState({
        selectedFile: file("report.docx"),
        previewState: "success",
        fileList: [file("report.docx")],
        editSessions: {
          "report.docx": {
            id: "sess-1",
            filePath: "/docs/report.docx",
            fileName: "report.docx",
            format: "docx",
            draftPath: "/output/.office-drafts/sess-1/report.docx",
            draftRelativePath: ".office-drafts/sess-1/report.docx",
            revision: 1,
            status: "active",
            createdAt: 1,
            updatedAt: 1,
            operations: [],
          },
        },
        refreshFileList: refreshSpy,
        refreshEditSession: refreshSession,
        discardEditSession: discard,
        ensureEditSession: ensureSession,
      });
      render(<CenterPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("docx-preview")).toHaveAttribute(
          "data-has-source",
          "1",
        ),
      );
      window.dispatchEvent(new Event("focus"));
      await waitFor(() =>
        expect(refreshSession).toHaveBeenCalledWith("report.docx"),
      );
      await waitFor(() =>
        expect(screen.getByTestId("office-draft-status")).toHaveTextContent(
          "草稿冲突",
        ),
      );
      expect(screen.queryByTestId("preview-stale-banner")).toBeNull();
      expect(screen.getByTestId("office-draft-commit")).toBeDisabled();
      expect(screen.getByTestId("office-draft-save-copy")).not.toBeDisabled();
      expect(screen.getByTestId("docx-preview")).toHaveAttribute(
        "data-has-source",
        "1",
      );

      fireEvent.click(screen.getByTestId("office-draft-rebuild"));
      expect(screen.getByTestId("office-draft-dialog")).toBeTruthy();
      fireEvent.click(screen.getByTestId("office-draft-dialog-cancel"));
      expect(discard).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("office-draft-rebuild"));
      fireEvent.click(screen.getByTestId("office-draft-dialog-confirm"));
      await waitFor(() =>
        expect(discard).toHaveBeenCalledWith("report.docx"),
      );
      await waitFor(() =>
        expect(ensureSession).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "report.docx",
            name: "report.docx",
            path: "/docs/report.docx",
          }),
        ),
      );
    } finally {
      useOfficeStore.setState({
        refreshFileList: originalRefresh,
        refreshEditSession: originalRefreshSession,
        discardEditSession: originalDiscard,
        ensureEditSession: originalEnsure,
      });
    }
  });

  it("同名覆盖进入 loading 后同步 mtime 基准，不误报外部变更条", async () => {
    const refreshSpy = vi.fn(async () => {
      useOfficeStore.setState((state) => ({
        fileList: state.fileList.map((item) =>
          item.id === "note.txt" ? { ...item, mtime: 2000, size: 4096 } : item,
        ),
      }));
    });
    const originalRefresh = useOfficeStore.getState().refreshFileList;
    try {
      useOfficeStore.setState({
        selectedFile: file("note.txt"),
        previewState: "success",
        refreshFileList: refreshSpy,
      });
      render(<CenterPanel />);

      act(() => {
        useOfficeStore.setState({
          selectedFile: { ...file("note.txt"), mtime: 2000, size: 4096 },
          previewState: "loading",
        });
      });

      window.dispatchEvent(new Event("focus"));
      await waitFor(() => expect(refreshSpy).toHaveBeenCalled());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(screen.queryByTestId("preview-stale-banner")).toBeNull();
    } finally {
      useOfficeStore.setState({ refreshFileList: originalRefresh });
    }
  });

  it("工具栏「用系统应用打开」调用 fileOpenService，失败时展示错误提示", async () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "success",
    });
    openLocalFileMock.mockResolvedValueOnce(undefined);
    render(<CenterPanel />);

    fireEvent.click(screen.getByRole("button", { name: "用系统应用打开" }));
    await waitFor(() =>
      expect(openLocalFileMock).toHaveBeenCalledWith("/docs/note.txt"),
    );

    openLocalFileMock.mockRejectedValueOnce(new Error("HTTP 500"));
    fireEvent.click(screen.getByRole("button", { name: "用系统应用打开" }));
    await waitFor(() =>
      expect(screen.getByText("用系统应用打开失败")).toBeInTheDocument(),
    );
  });

  it("空态：未选中且未生成时显示引导文案", () => {
    render(<CenterPanel />);
    expect(
      screen.getByText("点击左侧文档预览，或让 AI 帮你创建一份"),
    ).toBeInTheDocument();
  });

  it("AI 生成中：显示生成文件名与进度", () => {
    useOfficeStore.setState({
      generationStatus: {
        active: true,
        fileName: "report.docx",
        progress: "正在生成正文",
      },
    });
    render(<CenterPanel />);
    expect(screen.getByText(/report\.docx/)).toBeInTheDocument();
    expect(screen.getByText("正在生成正文")).toBeInTheDocument();
  });

  it("缩放：Ctrl/Cmd + 滚轮缩放预览，普通滚轮不变，已处理的事件不重复缩放", () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "success",
    });
    render(<CenterPanel />);
    const content = screen.getByTestId("generic-preview");

    fireEvent.wheel(content, { deltaY: -100 });
    expect(useOfficeStore.getState().previewZoom).toBe(100);

    fireEvent.wheel(content, { deltaY: -100, ctrlKey: true });
    expect(useOfficeStore.getState().previewZoom).toBe(110);

    fireEvent.wheel(content, { deltaY: 100, metaKey: true });
    expect(useOfficeStore.getState().previewZoom).toBe(100);

    const ownHandler = (event: WheelEvent) => {
      if (event.ctrlKey) event.preventDefault();
    };
    content.addEventListener("wheel", ownHandler);
    fireEvent.wheel(content, { deltaY: -100, ctrlKey: true });
    expect(useOfficeStore.getState().previewZoom).toBe(100);
    content.removeEventListener("wheel", ownHandler);
  });

  it("缩放预设菜单：选择档位更新缩放并关闭菜单", () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "loading",
    });
    render(<CenterPanel />);
    fireEvent.click(screen.getByTestId("zoom-presets-toggle"));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "150%" }));
    expect(useOfficeStore.getState().previewZoom).toBe(150);
    expect(screen.getByText("150%")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("缩放：加减与适应宽度更新 store 并反映在 transform/尺寸", () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "loading",
    });
    const { container } = render(<CenterPanel />);
    const zoomLayer = container.querySelector(".origin-top-left") as HTMLElement;

    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(zoomLayer.style.transform).toBe("scale(1)");

    fireEvent.click(screen.getByLabelText("放大"));
    expect(useOfficeStore.getState().previewZoom).toBe(110);
    expect(screen.getByText("110%")).toBeInTheDocument();
    expect(zoomLayer.style.transform).toBe("scale(1.1)");
    expect(zoomLayer.style.width).toBe(`${10000 / 110}%`);

    fireEvent.click(screen.getByLabelText("缩小"));
    fireEvent.click(screen.getByLabelText("缩小"));
    expect(useOfficeStore.getState().previewZoom).toBe(90);
    expect(zoomLayer.style.transform).toBe("scale(0.9)");

    fireEvent.click(screen.getByText("90%"));
    expect(useOfficeStore.getState().previewZoom).toBe(100);
    expect(zoomLayer.style.transform).toBe("scale(1)");
  });

  it("缩放上下限：400% 不再放大、25% 不再缩小", () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewZoom: 400,
    });
    const { rerender } = render(<CenterPanel />);
    fireEvent.click(screen.getByLabelText("放大"));
    expect(useOfficeStore.getState().previewZoom).toBe(400);

    act(() => {
      useOfficeStore.setState({ previewZoom: 25 });
    });
    rerender(<CenterPanel />);
    fireEvent.click(screen.getByLabelText("缩小"));
    expect(useOfficeStore.getState().previewZoom).toBe(25);
  });

  it("错误态：显示错误信息，重试回到 loading，下载失败弹出提示", async () => {
    downloadMock.mockResolvedValue({ ok: false, message: "boom" });
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "error",
      previewError: "坏文件",
    });
    render(<CenterPanel />);

    expect(screen.getByText("坏文件")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "下载后用本地应用打开" }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("下载失败");
    });
    expect(downloadMock).toHaveBeenCalledWith("note.txt");

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(useOfficeStore.getState().previewState).toBe("loading");
  });

  it("工具栏「撤销上次编辑」：调用 /v1/doc/undo 并刷新预览；失败展示提示", async () => {
    const undoSpy = vi
      .spyOn(officeApi, "undoDoc")
      .mockResolvedValueOnce({ success: true, restored: true });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const originalRefresh = useOfficeStore.getState().refreshFileList;
    try {
      useOfficeStore.setState({
        selectedFile: file("report.docx"),
        previewState: "error",
        previewError: "bad",
        previewCache: {
          "report.docx": { html: "<p>x</p>", timestamp: 1, mtime: 1000 },
        },
        refreshFileList: refreshSpy,
      });
      render(<CenterPanel />);

      // 非 Office 三件套不显示撤销入口
      act(() => {
        useOfficeStore.setState({
          selectedFile: file("note.txt"),
          previewState: "error",
          previewError: "bad",
        });
      });
      expect(screen.queryByTestId("undo-last-edit")).toBeNull();

      act(() => {
        useOfficeStore.setState({
          selectedFile: file("report.docx"),
          previewState: "error",
          previewError: "bad",
        });
      });
      fireEvent.click(screen.getByTestId("undo-last-edit"));
      await waitFor(() =>
        expect(undoSpy).toHaveBeenCalledWith("/docs/report.docx", 0),
      );
      await waitFor(() => expect(refreshSpy).toHaveBeenCalled());
      expect(
        useOfficeStore.getState().previewCache["report.docx"],
      ).toBeUndefined();
      expect(useOfficeStore.getState().previewState).toBe("loading");

      // 失败（无历史备份）→ 错误提示
      undoSpy.mockResolvedValueOnce({
        ok: false,
        error: { message: "无可用备份，无法撤销" },
      });
      act(() => {
        useOfficeStore.setState({
          selectedFile: file("report.docx"),
          previewState: "error",
          previewError: "bad",
        });
      });
      fireEvent.click(screen.getByTestId("undo-last-edit"));
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          "撤销失败（无可用历史备份）",
        ),
      );
    } finally {
      undoSpy.mockRestore();
      useOfficeStore.setState({
        refreshFileList: originalRefresh,
        previewCache: {},
      });
    }
  });

  it("活动草稿会话：预览切草稿源并展示草稿栏，撤销/发布/放弃走 store 动作", async () => {
    const undo = vi.fn().mockResolvedValue({ ok: true });
    const redo = vi.fn().mockResolvedValue({ ok: true });
    const commit = vi.fn().mockResolvedValue({ ok: true });
    const discard = vi.fn().mockResolvedValue({ ok: true });
    const refresh = vi.fn().mockResolvedValue(undefined);
    const refreshSession = vi.fn().mockResolvedValue(null);
    const original = useOfficeStore.getState();
    try {
      useOfficeStore.setState({
        selectedFile: file("report.docx"),
        previewState: "loading",
        fileList: [file("report.docx")],
        editSessions: {
          "report.docx": {
            id: "sess-1",
            filePath: "/docs/report.docx",
            fileName: "report.docx",
            format: "docx",
            draftPath: "/output/.office-drafts/sess-1/report.docx",
            draftRelativePath: ".office-drafts/sess-1/report.docx",
            revision: 2,
            status: "active",
            createdAt: 1,
            updatedAt: 2,
            operations: [],
            redoStack: [{ revision: 3 }],
          },
        },
        undoEditSession: undo,
        redoEditSession: redo,
        commitEditSession: commit,
        discardEditSession: discard,
        refreshEditSession: refreshSession,
        refreshFileList: refresh,
      });
      render(<CenterPanel />);
      expect(screen.getByTestId("office-draft-bar")).toBeTruthy();
      expect(screen.getByTestId("office-draft-status")).toHaveTextContent(
        "第 2 步",
      );
      await waitFor(() =>
        expect(screen.getByTestId("docx-preview")).toHaveAttribute(
          "data-has-source",
          "1",
        ),
      );

      fireEvent.click(screen.getByTestId("office-draft-undo"));
      await waitFor(() => expect(undo).toHaveBeenCalledWith("report.docx"));

      await waitFor(() =>
        expect(screen.getByTestId("office-draft-redo")).not.toBeDisabled(),
      );
      fireEvent.click(screen.getByTestId("office-draft-redo"));
      await waitFor(() => expect(redo).toHaveBeenCalledWith("report.docx"));
      await waitFor(() =>
        expect(screen.getByTestId("office-draft-commit")).not.toBeDisabled(),
      );

      fireEvent.keyDown(window, { key: "z", ctrlKey: true });
      await waitFor(() => expect(undo).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.getByTestId("office-draft-undo")).not.toBeDisabled(),
      );
      fireEvent.keyDown(window, {
        key: "z",
        ctrlKey: true,
        shiftKey: true,
      });
      await waitFor(() => expect(redo).toHaveBeenCalledTimes(2));
      const input = document.createElement("input");
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: "z", ctrlKey: true });
      expect(undo).toHaveBeenCalledTimes(2);
      input.remove();

      fireEvent.click(screen.getByTestId("office-draft-commit"));
      expect(screen.getByTestId("office-draft-dialog")).toBeTruthy();
      expect(commit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("office-draft-dialog-cancel"));
      expect(screen.queryByTestId("office-draft-dialog")).toBeNull();

      commit.mockResolvedValueOnce({
        ok: true,
        filePath: "/output/report-copy.docx",
      });
      fireEvent.click(screen.getByTestId("office-draft-save-copy"));
      const copyNameInput = screen.getByTestId(
        "office-draft-copy-filename",
      ) as HTMLInputElement;
      expect(copyNameInput.value).toBe("report-副本.docx");
      fireEvent.change(copyNameInput, {
        target: { value: "report-copy.docx" },
      });
      fireEvent.click(screen.getByTestId("office-draft-dialog-confirm"));
      await waitFor(() =>
        expect(commit).toHaveBeenCalledWith("report.docx", {
          mode: "copy",
          filename: "report-copy.docx",
        }),
      );

      await waitFor(() =>
        expect(screen.getByTestId("office-draft-commit")).not.toBeDisabled(),
      );
      fireEvent.click(screen.getByTestId("office-draft-commit"));
      expect(screen.getByTestId("office-draft-dialog")).toBeTruthy();
      fireEvent.click(screen.getByTestId("office-draft-dialog-confirm"));
      await waitFor(() => expect(commit).toHaveBeenCalledWith("report.docx"));
      await waitFor(() =>
        expect(screen.getByTestId("office-draft-discard")).not.toBeDisabled(),
      );

      fireEvent.click(screen.getByTestId("office-draft-discard"));
      await waitFor(() => expect(discard).toHaveBeenCalledWith("report.docx"));
    } finally {
      useOfficeStore.setState({
        editSessions: original.editSessions,
        undoEditSession: original.undoEditSession,
        redoEditSession: original.redoEditSession,
        commitEditSession: original.commitEditSession,
        discardEditSession: original.discardEditSession,
        refreshEditSession: original.refreshEditSession,
        refreshFileList: original.refreshFileList,
      });
    }
  });

  it("草稿操作记录：展示人工/AI 步骤并支持点击定位高亮", async () => {
    const original = useOfficeStore.getState();
    const originalUndo = original.undoEditSession;
    const undo = vi.fn(async (fileId: string) => {
      const current = useOfficeStore.getState().editSessions[fileId];
      if (!current) return { ok: false, error: "no session" };
      const revision = Math.max(0, current.revision - 1);
      useOfficeStore.setState((state) => ({
        editSessions: {
          ...state.editSessions,
          [fileId]: {
            ...current,
            revision,
            operations: current.operations.filter(
              (item) => item.revision <= revision,
            ),
          },
        },
      }));
      return { ok: true };
    });
    try {
      useOfficeStore.setState({
        selectedFile: file("report.docx"),
        previewState: "success",
        fileList: [file("report.docx")],
        pendingFocusAnchor: null,
        undoEditSession: undo,
        editSessions: {
          "report.docx": {
            id: "sess-1",
            filePath: "/docs/report.docx",
            fileName: "report.docx",
            format: "docx",
            draftPath: "/output/.office-drafts/sess-1/report.docx",
            draftRelativePath: ".office-drafts/sess-1/report.docx",
            revision: 2,
            status: "active",
            createdAt: 1,
            updatedAt: 2,
            operations: [
              {
                revision: 1,
                origin: "user",
                op: "set",
                summary: "人工修改标题",
                timestamp: 1,
              },
              {
                revision: 2,
                origin: "ai",
                op: "set",
                summary: "AI 修改正文",
                timestamp: 2,
                reference: "[[office:report.docx#docx:paragraph=2]]",
                changeSummary: {
                  mode: "text",
                  changed: true,
                  summary: "AI 修改正文",
                  additions: ["新正文"],
                  removals: ["旧正文"],
                },
              },
            ],
          },
        },
      });
      render(<CenterPanel />);
      fireEvent.click(screen.getByTestId("office-draft-history-toggle"));
      const history = screen.getByTestId("office-draft-history");
      expect(history).toHaveTextContent("人工");
      expect(history).toHaveTextContent("AI");
      expect(history).toHaveTextContent("AI 修改正文");
      expect(screen.getByTestId("office-draft-history-count")).toHaveTextContent(
        "2 / 2",
      );
      expect(screen.getByTestId("office-draft-history-locate-1")).toBeDisabled();
      fireEvent.click(screen.getByTestId("office-draft-history-locate-2"));
      expect(useOfficeStore.getState().pendingFocusAnchor).toEqual({
        fileId: "report.docx",
        target: { kind: "docx", paragraphIndex: 1 },
      });
      expect(
        screen
          .getByTestId("office-draft-history-step-2")
          .getAttribute("data-located"),
      ).toBe("true");

      expect(
        screen.queryByTestId("office-draft-history-diff-2"),
      ).toBeNull();
      fireEvent.click(
        screen.getByTestId("office-draft-history-diff-toggle-2"),
      );
      const diff = screen.getByTestId("office-draft-history-diff-2");
      expect(diff).toHaveTextContent("- 旧正文");
      expect(diff).toHaveTextContent("+ 新正文");
      fireEvent.click(
        screen.getByTestId("office-draft-history-filter-ai"),
      );
      expect(screen.getByTestId("office-draft-history-step-2")).toBeTruthy();
      expect(screen.queryByTestId("office-draft-history-step-1")).toBeNull();
      expect(screen.getByTestId("office-draft-history-count")).toHaveTextContent(
        "1 / 2",
      );
      fireEvent.click(
        screen.getByTestId("office-draft-history-filter-user"),
      );
      expect(screen.getByTestId("office-draft-history-step-1")).toBeTruthy();
      expect(screen.queryByTestId("office-draft-history-step-2")).toBeNull();
      fireEvent.click(
        screen.getByTestId("office-draft-history-filter-all"),
      );
      expect(screen.getByTestId("office-draft-history-step-1")).toBeTruthy();
      expect(screen.getByTestId("office-draft-history-step-2")).toBeTruthy();
      fireEvent.change(
        screen.getByTestId("office-draft-history-time-filter"),
        { target: { value: "today" } },
      );
      expect(history).toHaveTextContent("没有匹配的操作");
      fireEvent.change(
        screen.getByTestId("office-draft-history-time-filter"),
        { target: { value: "all" } },
      );
      expect(screen.getByTestId("office-draft-history-step-1")).toBeTruthy();
      fireEvent.change(
        screen.getByTestId("office-draft-history-search"),
        { target: { value: "旧正文" } },
      );
      expect(screen.getByTestId("office-draft-history-step-2")).toBeTruthy();
      expect(screen.queryByTestId("office-draft-history-step-1")).toBeNull();
      fireEvent.change(
        screen.getByTestId("office-draft-history-search"),
        { target: { value: "完全不存在" } },
      );
      expect(history).toHaveTextContent("没有匹配的操作");
      fireEvent.click(
        screen.getByTestId("office-draft-history-clear-filters"),
      );
      expect(screen.getByTestId("office-draft-history-step-1")).toBeTruthy();
      expect(screen.getByTestId("office-draft-history-step-2")).toBeTruthy();
      expect(screen.getByTestId("office-draft-history-count")).toHaveTextContent(
        "2 / 2",
      );
      expect(
        screen.queryByTestId("office-draft-history-clear-filters"),
      ).toBeNull();
      expect(screen.getByTestId("office-draft-history-copy")).toBeTruthy();
      expect(screen.getByTestId("office-draft-history-export")).toBeTruthy();
      expect(
        screen.getByTestId("office-draft-history-export-json"),
      ).toBeTruthy();

      fireEvent.click(screen.getByTestId("office-draft-history-undo-1"));
      await waitFor(() => expect(undo).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          useOfficeStore.getState().editSessions["report.docx"]?.revision,
        ).toBe(1),
      );
      expect(screen.queryByTestId("office-draft-history-step-2")).toBeNull();
    } finally {
      useOfficeStore.setState({
        editSessions: original.editSessions,
        pendingFocusAnchor: original.pendingFocusAnchor,
        undoEditSession: originalUndo,
      });
    }
  });

  it("打开文件时校验恢复的草稿会话：失效会话被清理", async () => {
    const refresh = vi.fn(async (fileId: string) => {
      useOfficeStore.setState((state) => {
        if (!(fileId in state.editSessions)) return state;
        const editSessions = { ...state.editSessions };
        delete editSessions[fileId];
        return { editSessions };
      });
      return null;
    });
    const originalRefresh = useOfficeStore.getState().refreshEditSession;
    try {
      useOfficeStore.setState({
        selectedFile: file("report.docx"),
        previewState: "success",
        fileList: [file("report.docx")],
        editSessions: {
          "report.docx": {
            id: "sess-1",
            filePath: "/docs/report.docx",
            fileName: "report.docx",
            format: "docx",
            draftPath: "/output/.office-drafts/sess-1/report.docx",
            draftRelativePath: ".office-drafts/sess-1/report.docx",
            revision: 1,
            status: "active",
            createdAt: 1,
            updatedAt: 1,
            operations: [],
          },
        },
        refreshEditSession: refresh,
      });
      render(<CenterPanel />);
      await waitFor(() =>
        expect(refresh).toHaveBeenCalledWith("report.docx"),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("office-draft-bar")).toBeNull(),
      );
    } finally {
      useOfficeStore.setState({
        refreshEditSession: originalRefresh,
        editSessions: {},
      });
    }
  });

  it("选中普通文本文件走 GenericFileRenderer，旧版 .doc 显示不支持提示", () => {
    useOfficeStore.setState({
      selectedFile: file("note.txt"),
      previewState: "loading",
    });
    const { rerender } = render(<CenterPanel />);
    expect(screen.getByTestId("generic-preview")).toHaveTextContent("note.txt");

    act(() => {
      useOfficeStore.setState({
        selectedFile: file("old.doc"),
        previewState: "loading",
      });
    });
    rerender(<CenterPanel />);
    expect(screen.getByText(/无法内联预览/)).toBeInTheDocument();
  });

  it("PDF 文件不套外层 CSS scale，缩放值透传给渲染器按比例重绘", () => {
    useOfficeStore.setState({
      selectedFile: file("report.pdf"),
      previewState: "loading",
    });
    const { container } = render(<CenterPanel />);

    expect(container.querySelector(".origin-top-left")).toBeNull();
    const preview = screen.getByTestId("generic-preview");
    expect(preview).toHaveTextContent("report.pdf");
    expect(preview).toHaveAttribute("data-zoom", "100");

    fireEvent.click(screen.getByLabelText("放大"));
    expect(preview).toHaveAttribute("data-zoom", "110");
    expect(useOfficeStore.getState().previewZoom).toBe(110);
  });

  it("图片文件同样由渲染器消费缩放，不套外层 CSS scale", () => {
    useOfficeStore.setState({
      selectedFile: file("photo.png"),
      previewState: "loading",
    });
    const { container } = render(<CenterPanel />);
    expect(container.querySelector(".origin-top-left")).toBeNull();
    expect(screen.getByTestId("generic-preview")).toHaveAttribute(
      "data-zoom",
      "100",
    );
  });

  it("拖放文件列表项到中栏：选中该文件并进入 loading 预览态", () => {
    render(<CenterPanel />);
    const region = screen.getByRole("region", { name: "文档预览" });

    fireEvent.drop(region, {
      dataTransfer: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? "note.txt" : ""),
      },
    });

    const state = useOfficeStore.getState();
    expect(state.selectedFile?.id).toBe("note.txt");
    expect(state.previewState).toBe("loading");
  });

  it("Office 三件套可切换「预览 / 打印视图」，打印视图内联服务端 PDF", async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const createSpy = vi.fn(() => "blob:print-view");
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createSpy,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeSpy,
    });
    const printSpy = vi
      .spyOn(officeApi, "printDoc")
      .mockResolvedValue({ ok: true, data: new Blob(["pdf"]) });
    try {
      useOfficeStore.setState({
        selectedFile: file("note.txt"),
        previewState: "loading",
      });
      render(<CenterPanel />);
      expect(screen.queryByTestId("view-tab-print")).toBeNull();

      act(() => {
        useOfficeStore.setState({
          selectedFile: file("report.docx"),
          previewState: "loading",
        });
      });
      await waitFor(() =>
        expect(screen.getByTestId("docx-preview")).toBeTruthy(),
      );
      fireEvent.click(screen.getByTestId("view-tab-print"));
      await waitFor(() =>
        expect(screen.getByTestId("print-view-frame")).toBeTruthy(),
      );
      expect(printSpy).toHaveBeenCalledWith("report.docx");
      expect(
        screen.getByTestId("print-view-frame").getAttribute("src"),
      ).toBe("blob:print-view");
      expect(screen.queryByRole("button", { name: "缩小" })).toBeNull();

      fireEvent.click(screen.getByTestId("view-tab-preview"));
      await waitFor(() =>
        expect(screen.queryByTestId("print-view-frame")).toBeNull(),
      );
      expect(screen.getByTestId("docx-preview")).toBeTruthy();
    } finally {
      printSpy.mockRestore();
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: originalRevoke,
      });
    }
  });

  it("Office 三件套工具栏显示编辑工具栏，非 Office 不显示", () => {
    useOfficeStore.setState({
      selectedFile: file("report.docx"),
      previewState: "success",
    });
    render(<CenterPanel />);
    expect(screen.getByTestId("office-edit-toolbar")).toBeTruthy();
    expect(screen.getByTestId("office-edit-formatParagraph")).toBeTruthy();

    act(() => {
      useOfficeStore.setState({
        selectedFile: file("note.txt"),
        previewState: "success",
      });
    });
    expect(screen.queryByTestId("office-edit-toolbar")).toBeNull();
  });
});
