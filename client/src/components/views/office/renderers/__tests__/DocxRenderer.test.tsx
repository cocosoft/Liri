// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * DocxRenderer 回归：纸张容器排版、清洗、标题/引用样式映射、图片内联、缓存与错误态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const downloadMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock },
}));

const convertToHtmlMock = vi.hoisted(() => vi.fn());
vi.mock("mammoth", () => ({
  default: {
    convertToHtml: convertToHtmlMock,
    images: { imgElement: (fn: unknown) => fn },
  },
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { DocxRenderer } from "../DocxRenderer";

const file: FileInfo = {
  id: "demo.docx",
  name: "demo.docx",
  size: 2048,
  mtime: 2000,
  path: "/docs/demo.docx",
};

describe("DocxRenderer 纸张化预览", () => {
  beforeEach(() => {
    downloadMock.mockReset();
    convertToHtmlMock.mockReset();
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob(["docx-bytes"]),
    });
    convertToHtmlMock.mockResolvedValue({
      value:
        '<h1>标题</h1><p>正文</p><table><tr><td>单元</td></tr></table><script>alert(1)</script><img src="data:image/png;base64,AAAA" alt="图">',
    });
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

  it("使用纸张容器与统一排版类渲染清洗后的内容，不再整页反色", async () => {
    const { container } = render(<DocxRenderer file={file} />);

    expect(await screen.findByText("标题")).toBeInTheDocument();
    const paper = screen.getByTestId("docx-paper");
    expect(paper.className).toContain("bg-white");
    const body = container.querySelector(".office-docx-body")!;
    expect(body.querySelector("table")).not.toBeNull();
    expect(body.querySelector("img")).not.toBeNull();
    // 脚本被 DOMPurify 清洗掉
    expect(body.querySelector("script")).toBeNull();
    // 容器无 invert/filter 反色
    expect(container.innerHTML).not.toContain("invert");
    expect(useOfficeStore.getState().previewState).toBe("success");
  });

  it("zoom 由纸张容器自行消费（CSS zoom），不依赖外层 scale", async () => {
    render(<DocxRenderer file={file} zoom={150} />);
    const paper = await screen.findByTestId("docx-paper");
    expect(paper).toHaveAttribute("data-zoom", "150");
    expect(paper.style.zoom).toBe("1.5");
  });

  it("mammoth 传入完整标题/引用样式映射与图片内联转换", async () => {
    render(<DocxRenderer file={file} />);
    await screen.findByText("标题");

    const options = convertToHtmlMock.mock.calls[0]?.[1] as {
      styleMap: string[];
      convertImage: (image: {
        contentType: string;
        read: (enc: string) => Promise<string>;
      }) => Promise<{ src: string }>;
    };
    expect(options.styleMap).toEqual(
      expect.arrayContaining([
        "p[style-name='Heading 1'] => h1:fresh",
        "p[style-name='Heading 6'] => h6:fresh",
        "p[style-name='Quote'] => blockquote:fresh",
      ]),
    );
    const converted = await options.convertImage({
      contentType: "image/png",
      read: async () => "AAAA",
    });
    expect(converted).toEqual({ src: "data:image/png;base64,AAAA" });
  });

  it("同一 mtime 二次打开命中缓存，不重复下载/解析", async () => {
    const first = render(<DocxRenderer file={file} />);
    await screen.findByText("标题");
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(convertToHtmlMock).toHaveBeenCalledTimes(1);
    first.unmount();

    downloadMock.mockClear();
    convertToHtmlMock.mockClear();
    render(<DocxRenderer file={file} />);
    expect(await screen.findByText("标题")).toBeInTheDocument();
    expect(downloadMock).not.toHaveBeenCalled();
    expect(convertToHtmlMock).not.toHaveBeenCalled();
  });

  it("下载返回 ok:false 时进入错误态", async () => {
    downloadMock.mockResolvedValue({
      ok: false,
      error: { message: "下载失败 x" },
    });
    render(<DocxRenderer file={file} />);

    await waitFor(() => {
      expect(useOfficeStore.getState().previewState).toBe("error");
    });
    expect(useOfficeStore.getState().previewError).toBe("下载失败 x");
  });

  it("source 模式：走自定义 loadBytes，不读写办公预览缓存与状态", async () => {
    const loadBytes = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode("docx").buffer);
    render(<DocxRenderer file={file} source={{ loadBytes }} />);

    expect(await screen.findByText("标题")).toBeInTheDocument();
    expect(loadBytes).toHaveBeenCalledTimes(1);
    expect(downloadMock).not.toHaveBeenCalled();
    expect(useOfficeStore.getState().previewState).toBe("idle");
    expect(useOfficeStore.getState().previewCache[file.id]).toBeUndefined();
  });

  it("source 模式失败时在组件内显示具体错误信息", async () => {
    const loadBytes = vi.fn().mockRejectedValue(new Error("路径不可读"));
    render(<DocxRenderer file={file} source={{ loadBytes }} />);

    expect(await screen.findByText("路径不可读")).toBeInTheDocument();
    expect(useOfficeStore.getState().previewState).toBe("idle");
  });

  it("文档内搜索：高亮命中计数、上下切换与关闭清理", async () => {
    convertToHtmlMock.mockResolvedValue({
      value: "<p>苹果 香蕉 苹果派</p>",
    });
    const { container } = render(<DocxRenderer file={file} />);
    expect(await screen.findByText("苹果 香蕉 苹果派")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("docx-search-toggle"));
    const input = screen.getByTestId("docx-search-input");
    fireEvent.change(input, { target: { value: "苹果" } });

    expect(screen.getByTestId("docx-search-count")).toHaveTextContent("1 / 2");
    let marks = container.querySelectorAll("mark.pdf-search-mark");
    expect(marks).toHaveLength(2);
    expect(marks[0]!.className).toContain("pdf-search-mark-active");
    expect(marks[1]!.className).not.toContain("pdf-search-mark-active");

    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    marks = container.querySelectorAll("mark.pdf-search-mark");
    expect(screen.getByTestId("docx-search-count")).toHaveTextContent("2 / 2");
    expect(marks[1]!.className).toContain("pdf-search-mark-active");
    expect(marks[0]!.className).not.toContain("pdf-search-mark-active");

    fireEvent.change(input, { target: { value: "不存在" } });
    expect(screen.getByTestId("docx-search-count")).toHaveTextContent("无结果");
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(0);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("docx-search-input")).toBeNull();
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(0);
  });

  it("标题达到两个及以上时展示文档大纲，点击跳转到对应标题锚点", async () => {
    convertToHtmlMock.mockResolvedValue({
      value: "<h1>第一章</h1><p>正文</p><h2>小节 A</h2>",
    });
    let scrolled: Element | null = null;
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled = this;
    };
    try {
      const { container } = render(<DocxRenderer file={file} />);
      const outline = await screen.findByTestId("docx-outline");
      const buttons = Array.from(outline.querySelectorAll("button"));
      expect(buttons.map((button) => button.textContent)).toEqual([
        "第一章",
        "小节 A",
      ]);
      const heading = container.querySelector("#docx-heading-2");
      expect(heading?.tagName).toBe("H2");

      fireEvent.click(buttons[1]!);
      expect(scrolled).toBe(heading);
      expect(buttons[1]).toHaveAttribute("aria-current", "true");
      expect(buttons[0]).not.toHaveAttribute("aria-current");
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });
});
