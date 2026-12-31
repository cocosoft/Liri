// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * PptxRenderer 回归：主舞台渲染、缩略图切换、上/下一页按钮、键盘翻页、缓存命中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const downloadMock = vi.hoisted(() => vi.fn());
const editDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock, editDoc: editDocMock },
}));

const loadPresentationMock = vi.hoisted(() => vi.fn());
const renderSlideWithInheritanceMock = vi.hoisted(() => vi.fn());
vi.mock("pptx-viewer", () => ({
  loadPresentation: loadPresentationMock,
  renderSlideWithInheritance: renderSlideWithInheritanceMock,
}));

vi.mock("../../../../../utils/pptxPreviewNormalize", () => ({
  preparePptxForPreview: (input: ArrayBuffer) => ({
    buffer: input,
    customGeometry: new Map(),
  }),
  inlinePptxBlobImages: async (raw: string) => raw,
  PPTX_TEXT_WARP_MARKERS: {
    archUp: "\u200B\u200C\u200D\u200B",
    archDown: "\u200D\u200C\u200B\u200D",
    wave1: "\u200C\u200B\u2060\u200D",
    wave2: "\u2060\u200D\u200C\u200B",
    wave4: "\u200B\u2060\u200D\u200C",
  },
}));

const extractNotesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/pptxNotes", () => ({
  extractPptxNotes: extractNotesMock,
}));

const extractHiddenSlidesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/pptxSlideMeta", () => ({
  extractPptxHiddenSlides: extractHiddenSlidesMock,
}));

const extractCommentsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/pptxComments", () => ({
  extractPptxComments: extractCommentsMock,
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { PptxRenderer } from "../PptxRenderer";

function makeSlideSvg(index: number): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 720 405");
  svg.innerHTML = `<rect width="720" height="405" fill="#ffffff" /><text x="20" y="60">Slide ${index}</text>`;
  return svg;
}

function mockFullscreen() {
  const requestMock = vi.fn().mockResolvedValue(undefined);
  const exitMock = vi.fn().mockResolvedValue(undefined);
  let fullscreenElement: Element | null = null;
  const originalRequest = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "requestFullscreen",
  );
  const originalExit = Object.getOwnPropertyDescriptor(
    document,
    "exitFullscreen",
  );
  const originalFullscreenElement = Object.getOwnPropertyDescriptor(
    document,
    "fullscreenElement",
  );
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
  return {
    requestMock,
    exitMock,
    setFullscreen(element: Element | null) {
      fullscreenElement = element;
    },
    restore() {
      if (originalRequest) {
        Object.defineProperty(
          Element.prototype,
          "requestFullscreen",
          originalRequest,
        );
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
    },
  };
}

async function enterPresenting(fs: ReturnType<typeof mockFullscreen>) {
  fireEvent.click(screen.getByRole("button", { name: "全屏放映" }));
  const preview = screen.getByTestId("pptx-preview");
  fs.setFullscreen(preview);
  act(() => {
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  return preview;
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
    editDocMock.mockReset();
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/demo.pptx",
      output: "已在共享草稿应用",
    });
    loadPresentationMock.mockReset();
    renderSlideWithInheritanceMock.mockReset();
    extractNotesMock.mockReset();
    extractNotesMock.mockReturnValue(["第一页备注", "", "第三页备注"]);
    extractHiddenSlidesMock.mockReset();
    extractHiddenSlidesMock.mockReturnValue([false, false, false]);
    extractCommentsMock.mockReset();
    extractCommentsMock.mockReturnValue([[], [], []]);
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob(["pptx-bytes"]),
    });
    loadPresentationMock.mockResolvedValue({
      slides: [{ index: 0 }, { index: 1 }, { index: 2 }],
      slideSize: { width: 720, height: 405 },
      slideLayouts: new Map(),
      slideMasters: new Map(),
      fonts: new Map(),
      cleanup: vi.fn(),
    });
    renderSlideWithInheritanceMock.mockImplementation(
      (slide: { index?: number }) => makeSlideSvg((slide?.index ?? 0) + 1),
    );
    useOfficeStore.setState({
      previewCache: {},
      previewState: "idle",
      previewError: null,
      selectedFile: null,
      previewAnchor: null,
      pendingFocusAnchor: null,
      composerRefs: [],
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

  it("首屏只渲染当前页，缩略图进入视口后按需渲染", async () => {
    const originalIO = globalThis.IntersectionObserver;
    const observers: Array<{
      callback: IntersectionObserverCallback;
      observed: Element[];
      unobserve: (el: Element) => void;
      disconnect: () => void;
      observe: (el: Element) => void;
    }> = [];
    class FakeIntersectionObserver {
      callback: IntersectionObserverCallback;
      observed: Element[] = [];
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(el: Element) {
        this.observed.push(el);
      }
      unobserve(el: Element) {
        this.observed = this.observed.filter((item) => item !== el);
      }
      disconnect() {
        this.observed = [];
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });
      expect(renderSlideWithInheritanceMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("pptx-thumb-placeholder-1")).toBeInTheDocument();
      expect(screen.getByTestId("pptx-thumb-placeholder-2")).toBeInTheDocument();

      const observer = observers[observers.length - 1]!;
      const thumb1 = observer.observed.find(
        (el) => el.getAttribute("data-slide-thumb") === "1",
      );
      expect(thumb1).toBeDefined();
      observer.callback(
        [{ isIntersecting: true, target: thumb1! } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      );
      await waitFor(() => {
        expect(screen.getByLabelText("幻灯片缩略图")).toHaveTextContent("Slide 2");
      });
      expect(renderSlideWithInheritanceMock).toHaveBeenCalledTimes(2);
      // 未进入视口的第 3 页仍未渲染
      expect(screen.getByTestId("pptx-thumb-placeholder-2")).toBeInTheDocument();
    } finally {
      if (originalIO) vi.stubGlobal("IntersectionObserver", originalIO);
      else vi.unstubAllGlobals();
    }
  });

  it("按页缓存：翻页只渲染目标页，回看已缓存页不重复渲染", async () => {
    const { unmount } = render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 2");
    expect(renderSlideWithInheritanceMock).toHaveBeenCalledTimes(2);

    const cachedHtml =
      useOfficeStore.getState().previewCache[file.id]?.html ?? "";
    const parts = cachedHtml.split("|||PPTX_SLIDE|||");
    expect(parts[0]).toContain("Slide 1");
    expect(parts[1]).toContain("Slide 2");
    expect(parts[2]).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "上一页" }));
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    expect(renderSlideWithInheritanceMock).toHaveBeenCalledTimes(2);
    unmount();
  });

  it("缓存命中缺页时按需回源补齐并渲染目标页", async () => {
    const first = render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    first.unmount();

    downloadMock.mockClear();
    loadPresentationMock.mockClear();
    renderSlideWithInheritanceMock.mockClear();
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(downloadMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 2");
    });
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(loadPresentationMock).toHaveBeenCalledTimes(1);
    expect(renderSlideWithInheritanceMock).toHaveBeenCalledTimes(1);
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
    renderSlideWithInheritanceMock.mockClear();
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
      version: 37,
      notes: ["第一页备注", "", "第三页备注"],
      hiddenSlides: [false, false, false],
      comments: [[], [], []],
      slideCount: 3,
    });
  });

  it("批注面板显示当前页批注，缩略图显示批注角标", async () => {
    extractCommentsMock.mockReturnValue([
      [{ author: "张三", date: "2024-05-01", text: "请核对数据" }],
      [],
      [{ author: "李四", text: "第三页批注" }],
    ]);
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    expect(screen.getByTestId("pptx-thumb-comments-0")).toHaveTextContent("1");
    expect(screen.queryByTestId("pptx-thumb-comments-1")).toBeNull();
    expect(screen.getByTestId("pptx-thumb-comments-2")).toHaveTextContent("1");

    const toggle = screen.getByTestId("pptx-comments-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("pptx-comments")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    const panel = screen.getByTestId("pptx-comments");
    expect(panel).toHaveTextContent("张三");
    expect(panel).toHaveTextContent("2024-05-01");
    expect(panel).toHaveTextContent("请核对数据");

    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-comments")).toHaveTextContent("本页无批注");
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    expect(screen.getByTestId("pptx-comments")).toHaveTextContent("第三页批注");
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

  it("内部幻灯片超链接点击跳转到目标页，外部链接不触发翻页", async () => {
    renderSlideWithInheritanceMock.mockImplementation(
      (slide: { index?: number }) => {
        const svg = makeSlideSvg((slide?.index ?? 0) + 1);
        if (slide.index === 0) {
          svg.innerHTML +=
            '<a href="#pptx-slide-2">Jump</a>' +
            '<a href="https://example.com/" target="_blank">External</a>';
        }
        return svg;
      },
    );
    const { container } = render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
    });
    const openMock = vi.spyOn(window, "open").mockImplementation(() => null);
    const external = container.querySelector(
      '[data-testid="pptx-stage"] a[href="https://example.com/"]',
    );
    expect(external).not.toBeNull();
    fireEvent.click(external!);
    expect(openMock).toHaveBeenCalledWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 1 页",
    );

    const jump = container.querySelector(
      '[data-testid="pptx-stage"] a[href="#pptx-slide-2"]',
    );
    expect(jump).not.toBeNull();
    fireEvent.click(jump!);
    expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
      "第 3 页",
    );
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 3");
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

  it("放映态演讲者视图：当前页 + 备注 + 下一页预览", async () => {
    const fs = mockFullscreen();
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });
      await enterPresenting(fs);
      const toggle = screen.getByTestId("pptx-presenter-toggle");
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByTestId("pptx-presenter-view")).toBeNull();

      fireEvent.click(toggle);
      expect(screen.getByTestId("pptx-presenter-view")).toBeInTheDocument();
      expect(screen.getByTestId("pptx-presenter-current")).toHaveTextContent(
        "Slide 1",
      );
      expect(screen.getByTestId("pptx-presenter-notes")).toHaveTextContent(
        "第一页备注",
      );
      await waitFor(() => {
        expect(screen.getByTestId("pptx-presenter-next")).toHaveTextContent(
          "Slide 2",
        );
      });

      fireEvent.keyDown(window, { key: "ArrowRight" });
      await waitFor(() => {
        expect(screen.getByTestId("pptx-presenter-next")).toHaveTextContent(
          "Slide 3",
        );
      });
      expect(screen.getByTestId("pptx-presenter-notes")).toHaveTextContent(
        "本页无备注",
      );

      fireEvent.keyDown(window, { key: "ArrowRight" });
      expect(screen.getByTestId("pptx-presenter-next-empty")).toHaveTextContent(
        "已是最后一页",
      );
    } finally {
      fs.restore();
    }
  });

  it("放映态舞台缩放与拖拽平移，拖拽后不误触发翻页", async () => {
    const fs = mockFullscreen();
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });
      await enterPresenting(fs);
      expect(screen.getByTestId("pptx-stage-zoom-value")).toHaveTextContent(
        "100%",
      );
      expect(screen.getByTestId("pptx-stage-zoom-out")).toBeDisabled();

      fireEvent.click(screen.getByTestId("pptx-stage-zoom-in"));
      expect(screen.getByTestId("pptx-stage-zoom-value")).toHaveTextContent(
        "125%",
      );
      const zoomedSlide = screen.getByTestId("pptx-slide");
      expect(zoomedSlide).toHaveAttribute("data-stage-scale", "1.25");
      expect((zoomedSlide as HTMLElement).style.transform).toContain(
        "scale(1.25)",
      );

      const stage = screen.getByTestId("pptx-stage");
      fireEvent.mouseDown(stage, { clientX: 100, clientY: 100 });
      fireEvent.mouseMove(window, { clientX: 150, clientY: 130 });
      fireEvent.mouseUp(window);
      const pannedSlide = screen.getByTestId("pptx-slide") as HTMLElement;
      expect(pannedSlide.style.transform).toContain("translate(50px, 30px)");
      expect(pannedSlide.style.transform).toContain("scale(1.25)");

      fireEvent.click(stage);
      expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");

      fireEvent.click(screen.getByTestId("pptx-stage-zoom-reset"));
      expect(screen.getByTestId("pptx-stage-zoom-value")).toHaveTextContent(
        "100%",
      );
      expect(
        (screen.getByTestId("pptx-slide") as HTMLElement).style.transform,
      ).toBe("");
      expect(screen.getByTestId("pptx-stage-zoom-out")).toBeDisabled();
    } finally {
      fs.restore();
    }
  });

  it("放映态按 Esc 退出全屏", async () => {
    const fs = mockFullscreen();
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });
      await enterPresenting(fs);
      expect(fs.exitMock).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(fs.exitMock).toHaveBeenCalledTimes(1);
    } finally {
      fs.restore();
    }
  });

  it("「询问 AI 关于本页」附带页码锚点与当前页摘要（备注优先，其次幻灯片文本）", async () => {
    const input = document.createElement("input");
    input.setAttribute("data-office-chat-input", "");
    document.body.appendChild(input);
    useOfficeStore.setState({
      selectedFile: file,
      composerRefs: [],
      previewAnchor: null,
    });
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });

      fireEvent.click(screen.getByTestId("pptx-ask-ai-slide"));
      let refs = useOfficeStore.getState().composerRefs;
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        source: "selection",
        anchor: { kind: "pptx", slideIndex: 0, slideCount: 3 },
        excerpt: "第一页备注",
      });
      expect(input.value).toBe("请帮我总结第 1 页的内容：");

      fireEvent.click(screen.getByRole("button", { name: "下一页" }));
      expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
        "第 2 页",
      );
      fireEvent.click(screen.getByTestId("pptx-ask-ai-slide"));
      refs = useOfficeStore.getState().composerRefs;
      // 同文件替换引用，不累加重复文件
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        anchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
      });
      expect(refs[0]?.excerpt).toContain("Slide 2");
      expect(input.value).toBe("请帮我总结第 2 页的内容：");
    } finally {
      input.remove();
    }
  });

  it("页内编辑：开启编辑后双击文本形状提交 set /slide[N]/shape[M]", async () => {
    loadPresentationMock.mockResolvedValueOnce({
      slides: [
        {
          index: 0,
          elements: [
            {
              type: "shape",
              id: "s1",
              bounds: { x: 0, y: 0, width: 360, height: 80 },
              text: { paragraphs: [{ runs: [{ text: "旧标题" }] }] },
            },
            {
              type: "text",
              id: "s2",
              bounds: { x: 0, y: 100, width: 360, height: 80 },
              text: { paragraphs: [{ runs: [{ text: "正文" }] }] },
            },
          ],
        },
      ],
      slideSize: { width: 720, height: 405 },
      slideLayouts: new Map(),
      slideMasters: new Map(),
      fonts: new Map(),
      cleanup: vi.fn(),
    });
    useOfficeStore.setState({ selectedFile: file, composerRefs: [] });
    try {
      render(<PptxRenderer file={file} />);
      await waitFor(() => {
        expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 1");
      });
      fireEvent.click(screen.getByTestId("pptx-toggle-inline-edit"));
      const shape = await screen.findByTestId("pptx-shape-1");
      fireEvent.doubleClick(shape);
      const input = (await screen.findByTestId(
        "pptx-inline-editor-input",
      )) as HTMLTextAreaElement;
      expect(input.value).toBe("旧标题");
      fireEvent.change(input, { target: { value: "新标题" } });
      fireEvent.click(screen.getByTestId("pptx-inline-editor-save"));
      await waitFor(() =>
        expect(editDocMock).toHaveBeenCalledWith("/docs/demo.pptx", {
          op: "set",
          path: "/slide[1]/shape[1]",
          props: { text: "新标题" },
        }),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("pptx-inline-editor-input")).toBeNull(),
      );
    } finally {
      useOfficeStore.setState({ selectedFile: null });
    }
  });

  it("0 幻灯片文件展示明确空演示提示而非通用渲染失败", async () => {
    loadPresentationMock.mockResolvedValueOnce({
      slides: [],
      slideSize: { width: 720, height: 405 },
      slideLayouts: new Map(),
      slideMasters: new Map(),
      fonts: new Map(),
      cleanup: vi.fn(),
    });
    render(<PptxRenderer file={file} />);
    expect(
      await screen.findByText(
        "该演示文稿不包含幻灯片（文件可能为空或已损坏）",
      ),
    ).toBeInTheDocument();
  });

  it("消费 pendingFocusAnchor 跳转到目标幻灯片并清空请求", async () => {
    useOfficeStore.setState({
      selectedFile: file,
      pendingFocusAnchor: {
        fileId: "demo.pptx",
        target: { kind: "pptx", slideIndex: 2 },
      },
    });
    render(<PptxRenderer file={file} />);
    await waitFor(() => {
      expect(screen.getByTestId("pptx-page-indicator")).toHaveTextContent(
        "第 3 页",
      );
    });
    expect(screen.getByTestId("pptx-stage")).toHaveTextContent("Slide 3");
    expect(useOfficeStore.getState().pendingFocusAnchor).toBeNull();
  });
});
