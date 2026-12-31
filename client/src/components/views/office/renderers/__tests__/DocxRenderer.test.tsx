// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * DocxRenderer 回归：纸张容器排版、清洗、标题/引用样式映射、图片内联、缓存与错误态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";

const downloadMock = vi.hoisted(() => vi.fn());
const editDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock, editDoc: editDocMock },
}));

const convertToHtmlMock = vi.hoisted(() => vi.fn());
vi.mock("mammoth", () => ({
  default: {
    convertToHtml: convertToHtmlMock,
    images: { imgElement: (fn: unknown) => fn },
  },
}));

const extractCommentsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../utils/docxComments", () => ({
  extractDocxComments: extractCommentsMock,
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { DocxRenderer } from "../DocxRenderer";

/** 构造两节 docx：封面节无页眉页脚，正文节带页眉页脚并从 1 重新编号 */
function makeMultiSectionDocxBlob(): Blob {
  const dec = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const wNs =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const rNs =
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const documentXml =
    dec +
    `<w:document ${wNs} ${rNs}><w:body>` +
    "<w:p><w:r><w:t>封面</w:t></w:r></w:p>" +
    '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/>' +
    '<w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1247" w:right="1134" w:bottom="1077" w:left="1134" w:header="624" w:footer="510"/>' +
    "</w:sectPr></w:pPr></w:p>" +
    "<w:p><w:r><w:t>正文</w:t></w:r></w:p>" +
    '<w:sectPr><w:pgNumType w:start="1"/><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1247" w:right="1134" w:bottom="1077" w:left="1134" w:header="567" w:footer="482"/>' +
    '<w:headerReference w:type="default" r:id="rId9"/>' +
    '<w:footerReference w:type="default" r:id="rId10"/></w:sectPr>' +
    "</w:body></w:document>";
  const rels =
    dec +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' +
    '<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' +
    "</Relationships>";
  const headerXml =
    dec + `<w:hdr ${wNs}><w:p><w:r><w:t>正文页眉</w:t></w:r></w:p></w:hdr>`;
  const footerXml =
    dec +
    `<w:ftr ${wNs}><w:p><w:r><w:t>第 </w:t></w:r>` +
    '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
    "<w:r><w:t> 页 本页共 </w:t></w:r>" +
    '<w:fldSimple w:instr=" SECTIONPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
    "<w:r><w:t> 页 总 </w:t></w:r>" +
    '<w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple>' +
    "<w:r><w:t> 页</w:t></w:r></w:p></w:ftr>";
  const zipped = zipSync({
    "[Content_Types].xml": strToU8(dec + "<Types/>"),
    "_rels/.rels": strToU8(dec + "<Relationships/>"),
    "word/document.xml": strToU8(documentXml),
    "word/_rels/document.xml.rels": strToU8(rels),
    "word/header1.xml": strToU8(headerXml),
    "word/footer1.xml": strToU8(footerXml),
  });
  return new Blob([zipped]);
}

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
    editDocMock.mockReset();
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/demo.docx",
      output: "已在共享草稿应用",
    });
    convertToHtmlMock.mockReset();
    extractCommentsMock.mockReset();
    extractCommentsMock.mockReturnValue([]);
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

  it("页内编辑：双击段落打开输入层，提交写入共享草稿", async () => {
    convertToHtmlMock.mockResolvedValue({
      value: "<p>旧段落</p>",
    });
    useOfficeStore.setState({ selectedFile: file, previewCache: {} });
    try {
      render(<DocxRenderer file={file} />);
      const paragraph = await screen.findByText("旧段落");
      fireEvent.doubleClick(paragraph);
      const input = (await screen.findByTestId(
        "docx-inline-editor-input",
      )) as HTMLTextAreaElement;
      expect(input.value).toBe("旧段落");
      fireEvent.change(input, { target: { value: "新段落" } });
      fireEvent.click(screen.getByTestId("docx-inline-editor-save"));
      await waitFor(() =>
        expect(editDocMock).toHaveBeenCalledWith("/docs/demo.docx", {
          op: "set",
          path: "/body/p[1]",
          props: { text: "新段落" },
        }),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("docx-inline-editor")).toBeNull(),
      );
    } finally {
      useOfficeStore.setState({ selectedFile: null });
    }
  });

  it("页内编辑失败：保留输入层并展示真实错误", async () => {
    convertToHtmlMock.mockResolvedValue({ value: "<p>旧段落</p>" });
    editDocMock.mockResolvedValueOnce({
      ok: false,
      error: "草稿结构校验失败",
    });
    useOfficeStore.setState({ selectedFile: file, previewCache: {} });
    try {
      render(<DocxRenderer file={file} />);
      fireEvent.doubleClick(await screen.findByText("旧段落"));
      const input = await screen.findByTestId("docx-inline-editor-input");
      fireEvent.change(input, { target: { value: "失败段落" } });
      fireEvent.click(screen.getByTestId("docx-inline-editor-save"));
      expect(
        await screen.findByTestId("docx-inline-editor-error"),
      ).toHaveTextContent("草稿结构校验失败");
      expect(screen.getByTestId("docx-inline-editor")).toBeTruthy();
    } finally {
      useOfficeStore.setState({ selectedFile: null });
    }
  });

  it("正文超链接：外链新标签打开、内链在当前预览内滚动", async () => {
    convertToHtmlMock.mockResolvedValue({
      value:
        '<p><a href="https://example.com/doc">外链</a></p>' +
        '<p><a href="#footnote-1">脚注</a></p>' +
        '<p id="footnote-1">脚注内容</p>',
    });
    const openMock = vi.spyOn(window, "open").mockImplementation(() => null);
    const scrollMock = vi.fn();
    const originalScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollMock;
    try {
      const { container } = render(<DocxRenderer file={file} />);
      await screen.findByText("外链");
      fireEvent.click(
        container.querySelector('a[href="https://example.com/doc"]')!,
      );
      expect(openMock).toHaveBeenCalledWith(
        "https://example.com/doc",
        "_blank",
        "noopener,noreferrer",
      );
      expect(scrollMock).not.toHaveBeenCalled();
      fireEvent.click(container.querySelector('a[href="#footnote-1"]')!);
      expect(scrollMock).toHaveBeenCalledWith({
        block: "start",
        behavior: "smooth",
      });
      expect(openMock).toHaveBeenCalledTimes(1);
    } finally {
      Element.prototype.scrollIntoView = originalScroll;
    }
  });

  it("批注开关展示只读批注侧栏（含引用片段），缓存命中仍恢复批注", async () => {
    extractCommentsMock.mockReturnValue([
      {
        id: "1",
        author: "张三",
        date: "2024-06-01",
        text: "请核对数据",
        quote: "关键句",
      },
    ]);
    const first = render(<DocxRenderer file={file} />);
    await screen.findByText("标题");
    const toggle = screen.getByTestId("docx-comments-toggle");
    expect(toggle).toHaveTextContent("批注");
    expect(screen.queryByTestId("docx-comments")).toBeNull();
    fireEvent.click(toggle);
    const panel = screen.getByTestId("docx-comments");
    expect(panel).toHaveTextContent("张三");
    expect(panel).toHaveTextContent("2024-06-01");
    expect(panel).toHaveTextContent("关键句");
    expect(panel).toHaveTextContent("请核对数据");
    first.unmount();

    extractCommentsMock.mockClear();
    render(<DocxRenderer file={file} />);
    await screen.findByText("标题");
    expect(extractCommentsMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("docx-comments-toggle"));
    expect(screen.getByTestId("docx-comments")).toHaveTextContent("请核对数据");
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

  it("旧版缓存缺少 cacheVersion 时不命中，回源重解析并写入新版本", async () => {
    useOfficeStore.setState({
      previewCache: {
        [file.id]: {
          html: "<p>旧内容</p>",
          timestamp: 1,
          mtime: file.mtime,
          data: JSON.stringify({ sections: [] }),
        },
      },
    });
    render(<DocxRenderer file={file} />);
    expect(await screen.findByText("标题")).toBeInTheDocument();
    expect(downloadMock).toHaveBeenCalledTimes(1);
    const entry = useOfficeStore.getState().previewCache[file.id];
    expect(JSON.parse(entry?.data ?? "{}")).toMatchObject({
      cacheVersion: 26,
    });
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

  it("多节文档：封面节无页眉页脚，正文节从第 1 页重新编号", async () => {
    downloadMock.mockResolvedValue({
      ok: true,
      data: makeMultiSectionDocxBlob(),
    });
    convertToHtmlMock.mockResolvedValue({
      value:
        '<p>封面</p><hr class="docx-page-break"><p>@@LIRI_SECTION_BREAK_1@@</p><p>正文</p>',
    });
    const { container } = render(<DocxRenderer file={file} />);

    expect(await screen.findByText("正文")).toBeInTheDocument();
    const papers = Array.from(
      container.querySelectorAll('[data-testid="docx-paper"]'),
    );
    expect(papers).toHaveLength(2);
    expect(
      papers[0]?.querySelector('[data-testid="docx-page-header"]'),
    ).toBeNull();
    expect(
      papers[0]?.querySelector('[data-testid="docx-page-footer"]'),
    ).toBeNull();
    expect(
      papers[1]?.querySelector('[data-testid="docx-page-header"]')?.textContent,
    ).toBe("正文页眉");
    expect(
      papers[1]?.querySelector('[data-testid="docx-page-footer"]')?.textContent,
    ).toBe("第 1 页 本页共 1 页 总 2 页");
    expect(papers[1]).toHaveAttribute("data-logical-page", "1");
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
