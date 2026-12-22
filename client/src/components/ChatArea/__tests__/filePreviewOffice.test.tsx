/**
 * 文件面板 Office / PDF 预览接入回归（2026-12-21）。
 *
 * 回归点：readFileToPreview 对 docx/xlsx/pptx/pdf 返回 content="" 的客户端直渲预览，
 * FilePreviewContent 的 content 判空守卫曾把这类文件永久挡在骨架屏，永远到不了
 * OfficePreview / PdfPreview 分支。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { FilePreview } from "../../../types";
import { STORAGE_KEYS } from "../../../constants/storage";

const openLocalFileMock = vi.fn();
vi.mock("../../../services/fileOpenService", () => ({
  openLocalFile: (...args: unknown[]) => openLocalFileMock(...args),
}));

const httpGetMock = vi.fn();
vi.mock("../../../services/httpClient", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../services/httpClient")>();
  return {
    ...actual,
    http: {
      ...actual.http,
      get: (...args: unknown[]) => httpGetMock(...args),
    },
  };
});

vi.mock("../OfficePreview", () => ({
  default: ({ file }: { file: FilePreview }) => (
    <div data-testid="office-preview">{file.name}</div>
  ),
}));

vi.mock("../PdfPreview", () => ({
  default: ({ file }: { file: FilePreview }) => (
    <div data-testid="pdf-preview">{file.name}</div>
  ),
}));

import FilePreviewContent from "../FilePreviewContent";

function makeFile(overrides: Partial<FilePreview>): FilePreview {
  return {
    path: "E:\\output\\demo.bin",
    name: "demo.bin",
    content: "",
    type: "docx",
    ...overrides,
  };
}

describe("FilePreviewContent — Office / PDF 直渲接入", () => {
  afterEach(() => {
    openLocalFileMock.mockReset();
    httpGetMock.mockReset();
    localStorage.removeItem(STORAGE_KEYS.authToken);
    vi.restoreAllMocks();
  });

  it.each(["docx", "xlsx", "pptx"] as const)(
    "%s 空 content 也进入 OfficePreview（不被加载骨架屏拦截）",
    (type) => {
      render(
        <FilePreviewContent
          file={makeFile({ type, name: `demo.${type}` })}
          onClose={() => {}}
        />,
      );
      expect(screen.getByTestId("office-preview")).toHaveTextContent(
        `demo.${type}`,
      );
    },
  );

  it("pdf 空 content 进入 PdfPreview", () => {
    render(
      <FilePreviewContent
        file={makeFile({ type: "pdf", name: "demo.pdf" })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("pdf-preview")).toHaveTextContent("demo.pdf");
  });

  it("聊天面板 PDF 无外层工具栏时提供缩放浮层，受控时不显示浮层", () => {
    const { unmount } = render(
      <FilePreviewContent
        file={makeFile({ type: "pdf", name: "demo.pdf" })}
        onClose={() => {}}
      />,
    );
    const resetBtn = screen.getByTestId("preview-zoom-reset");
    expect(resetBtn).toHaveTextContent("100%");
    fireEvent.click(screen.getByTestId("preview-zoom-in"));
    expect(resetBtn).toHaveTextContent("110%");
    fireEvent.click(screen.getByTestId("preview-zoom-out"));
    fireEvent.click(screen.getByTestId("preview-zoom-out"));
    expect(resetBtn).toHaveTextContent("90%");
    fireEvent.click(resetBtn);
    expect(resetBtn).toHaveTextContent("100%");
    unmount();

    render(
      <FilePreviewContent
        file={makeFile({ type: "pdf", name: "demo.pdf" })}
        contentZoom={150}
        onContentZoomChange={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId("preview-zoom-overlay")).toBeNull();
  });

  it("聊天面板图片默认显示缩放浮层并作用于图片展示尺寸", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "image",
          name: "pic.png",
          path: "E:\\output\\pic.png",
          content: "data:image/png;base64,AAAA",
        })}
        onClose={() => {}}
      />,
    );
    const img = screen.getByAltText("pic.png") as HTMLImageElement;
    Object.defineProperty(img, "naturalWidth", { value: 400, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: 200, configurable: true });
    fireEvent.load(img);
    expect(img.style.width).toBe("400px");

    fireEvent.click(screen.getByTestId("preview-zoom-in"));
    expect(img.style.width).toBe("440px");
    expect(img.style.height).toBe("220px");

    fireEvent.click(screen.getByTestId("preview-zoom-reset"));
    expect(img.style.width).toBe("400px");
  });

  it("CSV 默认表格视图，可切换到文本视图再切回", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "text",
          name: "data.csv",
          path: "E:\\output\\data.csv",
          content: "a,b\n1,2",
        })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("delimited-view-table")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("table")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("delimited-view-text"));
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "文本" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("code-preview-search")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("delimited-view-table"));
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  it("普通文本空 content 仍保持加载骨架屏", () => {
    render(
      <FilePreviewContent
        file={makeFile({ type: "text", name: "note.txt", content: "" })}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId("office-preview")).toBeNull();
    expect(screen.queryByTestId("pdf-preview")).toBeNull();
    expect(screen.getByText("加载中...")).toBeInTheDocument();
  });

  it("聊天预览头部支持用系统应用打开，失败展示提示", async () => {
    openLocalFileMock.mockRejectedValueOnce(new Error("open failed"));
    render(
      <FilePreviewContent
        file={makeFile({
          type: "text",
          name: "note.txt",
          path: "E:\\output\\note.txt",
          content: "hello",
        })}
        onClose={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId("file-open-with-system"));
    await waitFor(() =>
      expect(openLocalFileMock).toHaveBeenCalledWith("E:\\output\\note.txt"),
    );
    expect(await screen.findByTestId("file-header-error")).toHaveTextContent(
      "用系统应用打开失败",
    );
  });

  it("聊天预览头部支持带鉴权下载当前文件", async () => {
    httpGetMock.mockResolvedValue({
      ok: true,
      data: new Blob(["hello"], { type: "text/plain" }),
    });
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:download"),
      configurable: true,
      writable: true,
    });
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    render(
      <FilePreviewContent
        file={makeFile({
          type: "text",
          name: "note.txt",
          path: "E:\\output\\note.txt",
          content: "hello",
        })}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("file-download"));

    await waitFor(() =>
      expect(httpGetMock).toHaveBeenCalledWith(
        `/api/file/stream?path=${encodeURIComponent("E:\\output\\note.txt")}`,
        { responseType: "blob" },
      ),
    );
    expect(clickSpy).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:download");
  });

  it("下载失败时展示失败提示", async () => {
    httpGetMock.mockRejectedValueOnce(new Error("network down"));
    render(
      <FilePreviewContent
        file={makeFile({
          type: "text",
          name: "note.txt",
          path: "E:\\output\\note.txt",
          content: "hello",
        })}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("file-download"));
    expect(await screen.findByTestId("file-header-error")).toHaveTextContent(
      "下载失败",
    );
  });

  it("Markdown 预览展示 frontmatter 字段列表并从正文剥离", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "markdown",
          name: "doc.md",
          path: "E:\\output\\doc.md",
          content:
            "---\ntitle: Demo\ntags:\n  - a\n  - b\n---\n# Hello",
        })}
        onClose={() => {}}
      />,
    );
    const box = screen.getByTestId("md-frontmatter");
    expect(box).toHaveTextContent("title");
    expect(box).toHaveTextContent("Demo");
    expect(box).toHaveTextContent("tags");
    expect(box).toHaveTextContent("- a");
    expect(screen.getByText("Hello")).toBeInTheDocument();
  });

  it("Markdown 非法 frontmatter 原样展示源码块", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "markdown",
          name: "broken.md",
          path: "E:\\output\\broken.md",
          content: "---\nnot yaml line\n---\nBody text",
        })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByTestId("md-frontmatter-raw")).toHaveTextContent(
      "not yaml line",
    );
    expect(screen.getByText("Body text")).toBeInTheDocument();
  });

  it("JavaScript 预览可在运行预览与源码之间切换", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "code",
          name: "app.js",
          path: "E:\\output\\app.js",
          content: "console.log(1)",
          language: "javascript",
        })}
        onClose={() => {}}
      />,
    );
    expect(document.querySelector("iframe")).not.toBeNull();
    expect(screen.getByTestId("code-view-preview")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("code-view-source"));
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("console.log(1)");
    expect(screen.getByTestId("code-view-source")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("code-view-preview"));
    expect(document.querySelector("iframe")).not.toBeNull();
  });

  it("聊天 Markdown 预览可在预览与源码视图间切换", () => {
    render(
      <FilePreviewContent
        file={makeFile({
          type: "markdown",
          name: "doc.md",
          path: "E:\\output\\doc.md",
          content: "# Hello\n\n**bold**",
        })}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Hello")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("markdown-view-source"));
    expect(screen.queryByText("Hello")).toBeNull();
    expect(document.body.textContent).toContain("# Hello");
    expect(screen.getByTestId("markdown-view-source")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("markdown-view-preview"));
    expect(screen.getByText("Hello")).toBeInTheDocument();
  });

  it("音视频预览未配置鉴权时直接使用 staticUrl 流地址", () => {
    const staticUrl =
      "http://127.0.0.1:18990/api/file/stream?path=E%3A%5Coutput%5Ca.mp3";
    render(
      <FilePreviewContent
        file={makeFile({
          type: "audio",
          name: "a.mp3",
          path: "E:\\output\\a.mp3",
          content: "",
          staticUrl,
        })}
        onClose={() => {}}
      />,
    );
    const audio = document.querySelector("audio");
    expect(audio?.getAttribute("src")).toBe(staticUrl);
    expect(httpGetMock).not.toHaveBeenCalled();
  });

  it("音视频预览配置鉴权时经 http 鉴权读取为 blob URL，卸载释放", async () => {
    localStorage.setItem(STORAGE_KEYS.authToken, "test-token");
    httpGetMock.mockResolvedValue({
      ok: true,
      data: new Blob(["mp3"], { type: "audio/mpeg" }),
    });
    const createObjectURL = vi.fn(() => "blob:media-src");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });

    const { unmount } = render(
      <FilePreviewContent
        file={makeFile({
          type: "audio",
          name: "a.mp3",
          path: "E:\\output\\a.mp3",
          content: "",
          staticUrl:
            "http://127.0.0.1:18990/api/file/stream?path=E%3A%5Coutput%5Ca.mp3",
        })}
        onClose={() => {}}
      />,
    );

    expect(screen.getByRole("status")).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector("audio")?.getAttribute("src")).toBe(
        "blob:media-src",
      );
    });
    expect(httpGetMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent("E:\\output\\a.mp3")}`,
      { responseType: "blob" },
    );
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:media-src");
  });

  it("音视频直连加载失败时回退到带鉴权 Blob 读取", async () => {
    httpGetMock.mockResolvedValue({
      ok: true,
      data: new Blob(["mp3"], { type: "audio/mpeg" }),
    });
    const createObjectURL = vi.fn(() => "blob:fallback-media");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });

    const { unmount } = render(
      <FilePreviewContent
        file={makeFile({
          type: "audio",
          name: "a.mp3",
          path: "E:\\output\\a.mp3",
          content: "",
          staticUrl:
            "http://127.0.0.1:18990/api/file/stream?path=E%3A%5Coutput%5Ca.mp3",
        })}
        onClose={() => {}}
      />,
    );
    const audio = document.querySelector("audio")!;
    expect(audio.getAttribute("src")).toContain("/api/file/stream?");

    fireEvent.error(audio);

    await waitFor(() => {
      expect(document.querySelector("audio")?.getAttribute("src")).toBe(
        "blob:fallback-media",
      );
    });
    expect(httpGetMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent("E:\\output\\a.mp3")}`,
      { responseType: "blob" },
    );
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fallback-media");
  });
});
