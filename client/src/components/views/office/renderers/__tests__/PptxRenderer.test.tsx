// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PptxRenderer 回归：主舞台渲染、缩略图切换、上/下一页按钮、键盘翻页、缓存命中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const downloadMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock },
}));

const loadPresentationMock = vi.hoisted(() => vi.fn());
const getThumbnailsMock = vi.hoisted(() => vi.fn());
vi.mock("pptx-viewer", () => ({
  loadPresentation: loadPresentationMock,
  getThumbnails: getThumbnailsMock,
}));

vi.mock("../../../../../utils/pptxPreviewNormalize", () => ({
  normalizePptxForPreview: (input: ArrayBuffer) => input,
  inlinePptxBlobImages: async (raw: string) => raw,
}));

const extractNotesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/pptxNotes", () => ({
  extractPptxNotes: extractNotesMock,
}));

const extractHiddenSlidesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/pptxSlideMeta", () => ({
  extractPptxHiddenSlides: extractHiddenSlidesMock,
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { PptxRenderer } from "../PptxRenderer";

function makeSlideSvg(index: number): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 720 405");
  svg.innerHTML = `<rect width="720" height="405" fill="#ffffff" /><text x="20" y="60">Slide ${index}</text>`;
  return svg;
}

const file: FileInfo = {
  id: "demo.pptx",
  name: "demo.pptx",
  size: 4096,
  mtime: 3000,
  path: "/docs/demo.pptx",
};

describe("PptxRenderer 幻灯片播放器", () => {
  beforeEach(() => {
    downloadMock.mockReset();
    loadPresentationMock.mockReset();
    getThumbnailsMock.mockReset();
    extractNotesMock.mockReset();
    extractNotesMock.mockReturnValue(["第一页备注", "", "第三页备注"]);
    extractHiddenSlidesMock.mockReset();
    extractHiddenSlidesMock.mockReturnValue([false, false, false]);
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob(["pptx-bytes"]),
    });
    loadPresentationMock.mockResolvedValue({ cleanup: vi.fn() });
    getThumbnailsMock.mockReturnValue([
      makeSlideSvg(1),
      makeSlideSvg(2),
      makeSlideSvg(3),
    ]);
    useOfficeStore.setState({
      previewCache: {},
      previewState: "idle",
      previewError: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("渲染主舞台与页码，底部按钮可翻页", async () => {
    render(<PptxRenderer file={file} />);

    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(screen.getByText("共 3 页")).toBeInTheDocument();
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 2 页",
    );
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 2");

    fireEvent.click(screen.getByRole("button", { name: "上一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
  });

  it("zoom 由幻灯片画布自行消费（全屏放映时忽略）", async () => {
    render(<PptxRenderer file={file} zoom={150} />);
    const slide = await screen.findByTestId("pptx-slide");
    expect(slide).toHaveAttribute("data-zoom", "150");
    expect(slide.style.zoom).toBe("1.5");
  });

  it("点击缩略图切换当前页，键盘左右/Home/End 也可翻页", async () => {
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });

    const thumbs = screen.getByLabelText("幻灯片缩略图");
    const thumbButtons = thumbs.querySelectorAll("[data-slide-thumb]");
    expect(thumbButtons.length).toBe(3);
    fireEvent.click(thumbButtons[2]!);
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 3 页",
    );
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 3");
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();

    fireEvent.keyDown(window, { key: "Home" });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 2 页",
    );
    fireEvent.keyDown(window, { key: "End" });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 3 页",
    );
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 2 页",
    );
  });

  it("输入框聚焦时方向键不翻页", async () => {
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
    input.remove();
  });

  it("幻灯片搜索：命中页自动跳转、缩略图角标与上一个/下一个导航", async () => {
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });

    fireEvent.click(screen.getByTestId("pptx-search-toggle"));
    const input = screen.getByTestId("pptx-search-input");
    fireEvent.change(input, { target: { value: "Slide 2" } });
    await waitFor(() => {
      expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
        "第 2 页",
      );
    });
    expect(screen.getByTestId("pptx-search-count")).toHaveTextContent("1 / 1");
    expect(screen.getByTestId("pptx-thumb-match-1")).toHaveTextContent("1");
    await waitFor(() => {
      expect(
        screen.getByTestId("pptx-stage").querySelector(".pptx-search-mark")
          ?.textContent,
      ).toBe("Slide 2");
    });

    fireEvent.change(input, { target: { value: "Slide" } });
    await waitFor(() => {
      expect(screen.getByTestId("pptx-search-count")).toHaveTextContent(
        "1 / 3",
      );
    });
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent("第 1 页");

    fireEvent.click(screen.getByTestId("pptx-search-next"));
    expect(screen.getByTestId("pptx-search-count")).toHaveTextContent("2 / 3");
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent("第 2 页");
    await waitFor(() => {
      expect(
        screen
          .getByTestId("pptx-stage")
          .querySelector(".pptx-search-mark-active")?.textContent,
      ).toBe("Slide");
    });

    fireEvent.click(screen.getByTestId("pptx-search-prev"));
    expect(screen.getByTestId("pptx-search-count")).toHaveTextContent("1 / 3");
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent("第 1 页");
    await waitFor(() => {
      expect(
        screen
          .getByTestId("pptx-stage")
          .querySelector(".pptx-search-mark-active")?.textContent,
      ).toBe("Slide");
    });
  });

  it("同一 mtime 再次打开命中缓存，不重复下载/解析", async () => {
    const first = render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    first.unmount();

    downloadMock.mockClear();
    loadPresentationMock.mockClear();
    getThumbnailsMock.mockClear();
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(downloadMock).not.toHaveBeenCalled();
    expect(loadPresentationMock).not.toHaveBeenCalled();
  });

  it("下载 ok:false 时进入错误态", async () => {
    downloadMock.mockResolvedValue({
      ok: false,
      error: { message: "ppt 加载失败" },
    });
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(useOfficeStore.getState().previewState).toBe("error");
    });
    expect(useOfficeStore.getState().previewError).toBe("ppt 加载失败");
  });

  it("source 模式：走自定义 loadBytes，不写办公缓存/状态", async () => {
    const loadBytes = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode("pptx").buffer);
    render(<PptxRenderer file={file} source={{ loadBytes }} />);

    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(loadBytes).toHaveBeenCalledTimes(1);
    expect(downloadMock).not.toHaveBeenCalled();
    expect(useOfficeStore.getState().previewState).toBe("idle");
    expect(useOfficeStore.getState().previewCache[file.id]).toBeUndefined();
  });

  it("展示演讲者备注面板，翻页同步当前页备注并提示无备注页", async () => {
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    const toggle = screen.getByTestId("pptx-notes-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("pptx-notes")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTestId("pptx-notes")).toHaveTextContent("第一页备注");
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-notes")).toHaveTextContent("本页无备注");

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-notes")).toHaveTextContent("第三页备注");
  });

  it("缓存命中时从缓存 data 恢复备注，不重新提取", async () => {
    const first = render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    first.unmount();

    extractNotesMock.mockClear();
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(extractNotesMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pptx-notes-toggle"));
    expect(screen.getByTestId("pptx-notes")).toHaveTextContent("第一页备注");
  });

  it("旧版缓存（数组备注格式）不命中，回源重解析并写入新版本缓存", async () => {
    useOfficeStore.setState({
      previewCache: {
        [file.id]: {
          html: "旧幻灯片",
          timestamp: 1,
          mtime: file.mtime,
          data: JSON.stringify(["旧备注"]),
        },
      },
    });
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(extractNotesMock).toHaveBeenCalledTimes(1);
    const entry = useOfficeStore.getState().previewCache[file.id];
    expect(JSON.parse(entry?.data ?? "{}")).toMatchObject({
      version: 4,
      notes: ["第一页备注", "", "第三页备注"],
      hiddenSlides: [false, false, false],
    });
  });

  it("隐藏幻灯片显示标记，可开启跳过隐藏页翻页", async () => {
    extractHiddenSlidesMock.mockReturnValue([false, true, false]);
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });

    const thumb2 = document.querySelector('[data-slide-thumb="1"]');
    expect(thumb2).toHaveAttribute("data-hidden-slide", "true");
    expect(screen.getByTestId("pptx-hidden-badge-1")).toHaveTextContent("隐藏");
    const skip = screen.getByTestId("pptx-skip-hidden");
    expect(skip).toHaveAttribute("aria-pressed", "false");

    // 未开启跳过时逐页翻页会经过隐藏页
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 2 页",
    );

    fireEvent.keyDown(window, { key: "Home" });
    fireEvent.click(skip);
    expect(skip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 3 页",
    );
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "上一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );
  });

  it("开启跳过隐藏页时若当前停留在隐藏页会跳到最近可见页", async () => {
    extractHiddenSlidesMock.mockReturnValue([false, true, false]);
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 2 页",
    );
    fireEvent.click(screen.getByTestId("pptx-skip-hidden"));
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 3 页",
    );
  });

  it("所有页都无备注时不显示备注按钮", async () => {
    extractNotesMock.mockReturnValue(["", "", ""]);
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(screen.queryByTestId("pptx-notes-toggle")).toBeNull();
  });

  it("全屏放映：进入全屏隐藏信息栏与缩略图，退出按钮结束放映", async () => {
    const requestMock = vi.fn().mockResolvedValue(undefined);
    const exitMock = vi.fn().mockResolvedValue(undefined);
    const originalRequest = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "requestFullscreen",
    );
    const originalExit = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    const originalFullscreenElement = Object.getOwnPropertyDescriptor(
      document,
      "fullscreenElement",
    );
    let fullscreenElement: Element | null = null;
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      configurable: true,
      writable: true,
      value: requestMock,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitMock,
    });
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fullscreenElement,
    });
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });

      fireEvent.click(screen.getByRole("button", { name: "全屏放映" }));
      expect(requestMock).toHaveBeenCalledTimes(1);

      const preview = screen.getByTestId("pptx-preview");
      fullscreenElement = preview;
      act(() => {
        document.dispatchEvent(new Event("fullscreenchange"));
      });
      expect(preview).toHaveAttribute("data-presenting", "true");
      expect(screen.queryByTestId("pptx-page-indicator")).toBeNull();
      expect(screen.queryByLabelText("幻灯片缩略图")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "退出全屏" }));
      expect(exitMock).toHaveBeenCalledTimes(1);
      fullscreenElement = null;
      act(() => {
        document.dispatchEvent(new Event("fullscreenchange"));
      });
      expect(preview).not.toHaveAttribute("data-presenting");
      expect(screen.getByTestId("pptx-page-indicator")).toBeInTheDocument();
    } finally {
      if (originalRequest) {
        Object.defineProperty(Element.prototype, "requestFullscreen", originalRequest);
      } else {
        delete (Element.prototype as unknown as { requestFullscreen?: unknown })
          .requestFullscreen;
      }
      if (originalExit) {
        Object.defineProperty(document, "exitFullscreen", originalExit);
      } else {
        delete (document as unknown as { exitFullscreen?: unknown })
          .exitFullscreen;
      }
      if (originalFullscreenElement) {
        Object.defineProperty(
          document,
          "fullscreenElement",
          originalFullscreenElement,
        );
      } else {
        delete (document as unknown as { fullscreenElement?: unknown })
          .fullscreenElement;
      }
    }
  });
});
