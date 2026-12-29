import { afterEach, describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import DashboardPage from "../components/views/DashboardPage";
import FileExplorerPage from "../components/views/FileExplorerPage";
import KnowledgePage from "../components/views/KnowledgePage";
import AgentPage from "../components/views/AgentPage";
import { fileService } from "../services/fileService";
import { http } from "../services/httpClient";
import { openLocalFile } from "../services/fileOpenService";
import { useFileStore } from "../stores/fileStore";

vi.mock("../services/agentService", () => ({
  agentService: {
    listTasks: vi.fn().mockResolvedValue([]),
    createTask: vi.fn(),
    executeTask: vi.fn(),
    updateTask: vi.fn(),
    deleteTask: vi.fn(),
    cancelTask: vi.fn(),
    getTaskProgress: vi.fn(),
    getTaskLogs: vi.fn(),
  },
}));

vi.mock("../services/knowledgeService", () => ({
  knowledgeService: {
    listBases: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("../services/fileOpenService", () => ({
  openLocalFile: vi.fn(),
}));

vi.mock("../components/ChatArea/HtmlPreview", () => ({
  default: ({ file }: { file: { path: string; type: string } }) => {
    if (file.path === "broken.html") throw new Error("render failed");
    return (
      <div
        data-testid="mock-html-preview"
        data-type={file.type}
        data-path={file.path}
      />
    );
  },
}));

vi.mock("../components/ChatArea/PdfPreview", () => ({
  default: ({ file }: { file: { path: string; type: string } }) => (
    <div
      data-testid="mock-pdf-preview"
      data-type={file.type}
      data-path={file.path}
    />
  ),
}));

vi.mock("../components/ChatArea/OfficePreview", () => ({
  default: ({ file }: { file: { path: string; type: string } }) => (
    <div
      data-testid="mock-office-preview"
      data-type={file.type}
      data-path={file.path}
    />
  ),
}));

describe("DashboardPage", () => {
  it("renders title and refresh button", () => {
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    // 组件始终渲染标题、副标题和操作按钮
    expect(screen.getByText("仪表盘")).toBeInTheDocument();
    expect(screen.getByText("系统概览")).toBeInTheDocument();
    expect(screen.getByText("开始聊天")).toBeInTheDocument();
  });
});

describe("FileExplorerPage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useFileStore.setState({
      entries: [],
      currentPath: "",
      error: null,
      isLoading: false,
    });
  });

  it("renders title and workspace info", () => {
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    // 组件始终渲染标题和工作区信息
    expect(screen.getByText("文件枢纽")).toBeInTheDocument();
    expect(screen.getByText("未选择工作区")).toBeInTheDocument();
  });

  it("renders navigation buttons", () => {
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("上级目录")).toBeInTheDocument();
    expect(screen.getByText("返回聊天")).toBeInTheDocument();
  });

  it("代码文件预览弹窗使用 CodePreview", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      { name: "demo.ts", path: "demo.ts", type: "file", size: 12 },
    ]);
    vi.spyOn(fileService, "readFileDetail").mockResolvedValue({
      content: "const a = 1;",
      isBase64: false,
      mimeType: "text/plain",
    });
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    await waitFor(() =>
      expect(screen.getByTestId("code-preview-search")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(document.body.textContent).toContain("const a = 1;"),
    );
  });

  it("图片预览弹窗带鉴权读取文件流，不直连无鉴权 URL", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      {
        name: "photo.png",
        path: "E:\\output\\photo.png",
        type: "file",
        size: 32,
      },
    ]);
    const httpGet = vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: new Blob(["png"], { type: "image/png" }),
    } as never);
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:file-explorer-image"),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: vi.fn(),
      configurable: true,
      writable: true,
    });
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    const img = (await screen.findByAltText("photo.png")) as HTMLImageElement;
    expect(img.src).toBe("blob:file-explorer-image");
    expect(httpGet).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent("E:\\output\\photo.png")}`,
      { responseType: "blob" },
    );
  });

  it("HTML 文件预览复用 HtmlPreview，且不按文本读取", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      { name: "index.html", path: "index.html", type: "file", size: 10 },
    ]);
    const readDetail = vi.spyOn(fileService, "readFileDetail");
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    const previewNode = await screen.findByTestId("mock-html-preview");
    expect(previewNode).toHaveAttribute("data-path", "index.html");
    expect(readDetail).not.toHaveBeenCalled();
  });

  it("PDF 文件预览复用 PdfPreview，且不按文本读取", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      { name: "report.pdf", path: "report.pdf", type: "file", size: 10 },
    ]);
    const readDetail = vi.spyOn(fileService, "readFileDetail");
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    const previewNode = await screen.findByTestId("mock-pdf-preview");
    expect(previewNode).toHaveAttribute("data-path", "report.pdf");
    expect(readDetail).not.toHaveBeenCalled();
  });

  it.each(["docx", "xlsx", "pptx"])(
    "%s 文件预览复用 OfficePreview，且不按文本读取",
    async (ext) => {
      vi.spyOn(fileService, "listDir").mockResolvedValue([
        {
          name: `report.${ext}`,
          path: `report.${ext}`,
          type: "file",
          size: 10,
        },
      ]);
      const readDetail = vi.spyOn(fileService, "readFileDetail");
      render(
        <MemoryRouter>
          <FileExplorerPage />
        </MemoryRouter>,
      );

      fireEvent.click(await screen.findByText("👁️ 预览"));
      const previewNode = await screen.findByTestId("mock-office-preview");
      expect(previewNode).toHaveAttribute("data-type", ext);
      expect(previewNode).toHaveAttribute("data-path", `report.${ext}`);
      expect(readDetail).not.toHaveBeenCalled();
    },
  );

  it("Markdown 预览展示 frontmatter 并可切换源码", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      { name: "notes.md", path: "notes.md", type: "file", size: 20 },
    ]);
    vi.spyOn(fileService, "readFileDetail").mockResolvedValue({
      content: "---\ntitle: 测试文档\n---\n# 正文",
      isBase64: false,
      mimeType: "text/markdown",
    });
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    expect(await screen.findByTestId("md-frontmatter")).toHaveTextContent(
      "测试文档",
    );
    await waitFor(() => {
      fireEvent.click(screen.getByTestId("file-page-markdown-source"));
      expect(screen.queryByTestId("md-frontmatter")).toBeNull();
    });
    expect(document.body.textContent).toContain("title: 测试文档");
  });

  it("预览弹窗头部支持带鉴权下载与系统打开", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      {
        name: "note.txt",
        path: "E:\\output\\note.txt",
        type: "file",
        size: 12,
      },
    ]);
    vi.spyOn(fileService, "readFileDetail").mockResolvedValue({
      content: "hello",
      isBase64: false,
      mimeType: "text/plain",
    });
    const httpGet = vi.spyOn(http, "get").mockResolvedValue({
      ok: true,
      data: new Blob(["hello"], { type: "text/plain" }),
    } as never);
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:file-page-download"),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    vi.mocked(openLocalFile).mockResolvedValueOnce(undefined);
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    fireEvent.click(await screen.findByTestId("file-page-download"));
    await waitFor(() =>
      expect(httpGet).toHaveBeenCalledWith(
        `/api/file/stream?path=${encodeURIComponent("E:\\output\\note.txt")}`,
        { responseType: "blob" },
      ),
    );
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:file-page-download");

    fireEvent.click(screen.getByTestId("file-page-open-system"));
    await waitFor(() =>
      expect(openLocalFile).toHaveBeenCalledWith("E:\\output\\note.txt"),
    );
  });

  it("预览渲染器异常时错误边界兜底且保留弹窗头部", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      { name: "broken.html", path: "broken.html", type: "file", size: 10 },
    ]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    expect(await screen.findByText("预览渲染失败")).toBeInTheDocument();
    expect(screen.getByTestId("file-page-download")).toBeInTheDocument();
  });

  it("预览弹窗支持刷新重新读取文件内容", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      {
        name: "note.txt",
        path: "E:\\output\\note.txt",
        type: "file",
        size: 12,
      },
    ]);
    const readDetail = vi
      .spyOn(fileService, "readFileDetail")
      .mockResolvedValue({
        content: "hello",
        isBase64: false,
        mimeType: "text/plain",
      });
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    expect(await screen.findByTestId("file-page-refresh")).toBeInTheDocument();
    expect(readDetail).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("file-page-refresh"));
    await waitFor(() => expect(readDetail).toHaveBeenCalledTimes(2));
  });

  it("预览弹窗支持 Escape 关闭并具备 dialog 语义", async () => {
    vi.spyOn(fileService, "listDir").mockResolvedValue([
      {
        name: "note.txt",
        path: "E:\\output\\note.txt",
        type: "file",
        size: 12,
      },
    ]);
    vi.spyOn(fileService, "readFileDetail").mockResolvedValue({
      content: "hello",
      isBase64: false,
      mimeType: "text/plain",
    });
    render(
      <MemoryRouter>
        <FileExplorerPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText("👁️ 预览"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    // 等待 ModalOverlay 的 keydown effect 挂载后再触发 Escape（避免慢 runner 上的时序抖动）
    await waitFor(
      () => {
        fireEvent.keyDown(window, { key: "Escape" });
        expect(screen.queryByRole("dialog")).toBeNull();
      },
      { timeout: 3000 },
    );
  });
});

describe("KnowledgePage", () => {
  it("renders title", async () => {
    render(
      <MemoryRouter>
        <KnowledgePage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      const titles = screen.getAllByText("知识库");
      expect(titles.length).toBeGreaterThanOrEqual(1);
    });
  });
});

describe("AgentPage", () => {
  it("renders title and input", () => {
    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Agent 任务")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("输入任务名称...")).toBeInTheDocument();
  });

  it("shows empty task state", async () => {
    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("暂无任务")).toBeInTheDocument();
    });
  });

  it("renders action buttons", () => {
    render(
      <MemoryRouter>
        <AgentPage />
      </MemoryRouter>,
    );

    expect(screen.getByText("执行")).toBeInTheDocument();
    expect(screen.getByText("刷新")).toBeInTheDocument();
    expect(screen.getByText("返回聊天")).toBeInTheDocument();
  });
});
