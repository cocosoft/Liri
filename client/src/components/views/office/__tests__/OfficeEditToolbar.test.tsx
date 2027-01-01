import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useOfficeStore } from "../../../../stores/officeStore";

const editDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeApi", () => ({
  officeApi: { editDoc: editDocMock },
}));
const formFieldsMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeEditSession", () => ({
  officeEditSessionApi: { formFields: formFieldsMock },
}));

import { OfficeEditToolbar } from "../OfficeEditToolbar";

describe("OfficeEditToolbar 编辑工具栏", () => {
  beforeEach(() => {
    editDocMock.mockReset();
    formFieldsMock.mockReset();
    useOfficeStore.setState({ previewAnchor: null, editSessions: {} });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("Office 三件套与 PDF 显示编辑工具栏", () => {
    const pdfView = render(<OfficeEditToolbar fileName="report.pdf" />);
    expect(screen.getByTestId("office-edit-toolbar")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfRotate")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfDuplicate")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfExtract")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfInsertPages")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfMergeInto")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfWatermark")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfImageOverlay")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfFillForm")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfStamp")).toBeTruthy();
    expect(screen.getByTestId("office-edit-pdfAnnotation")).toBeTruthy();
    pdfView.unmount();

    render(<OfficeEditToolbar fileName="report.docx" />);
    expect(screen.getByTestId("office-edit-toolbar")).toBeTruthy();
    expect(screen.getByTestId("office-edit-formatParagraph")).toBeTruthy();
  });

  it("PDF 路径字段提供工作区 PDF/图片文件建议", () => {
    const originalFileList = useOfficeStore.getState().fileList;
    try {
      useOfficeStore.setState({
        fileList: [
          {
            id: "appendix.pdf",
            name: "appendix.pdf",
            path: "/docs/appendix.pdf",
            size: 10,
            mtime: 1,
          },
          {
            id: "logo.png",
            name: "logo.png",
            path: "/docs/logo.png",
            size: 10,
            mtime: 1,
          },
          {
            id: "report.docx",
            name: "report.docx",
            path: "/docs/report.docx",
            size: 10,
            mtime: 1,
          },
        ],
      });
      render(
        <OfficeEditToolbar fileName="report.pdf" filePath="/docs/report.pdf" />,
      );
      fireEvent.click(screen.getByTestId("office-edit-pdfInsertPages"));
      const pdfInput = screen.getByTestId("office-edit-field-source_filepath");
      expect(pdfInput).toHaveAttribute(
        "list",
        "office-edit-suggestions-source_filepath",
      );
      const pdfOptions = document.querySelectorAll(
        "#office-edit-suggestions-source_filepath option",
      );
      expect(pdfOptions).toHaveLength(1);
      expect(pdfOptions[0]).toHaveAttribute("value", "/docs/appendix.pdf");
      fireEvent.click(screen.getByTestId("office-edit-cancel"));

      fireEvent.click(screen.getByTestId("office-edit-pdfImageOverlay"));
      const imageInput = screen.getByTestId("office-edit-field-image_path");
      expect(imageInput).toHaveAttribute(
        "list",
        "office-edit-suggestions-image_path",
      );
      const imageOptions = document.querySelectorAll(
        "#office-edit-suggestions-image_path option",
      );
      expect(imageOptions).toHaveLength(1);
      expect(imageOptions[0]).toHaveAttribute("value", "/docs/logo.png");
    } finally {
      useOfficeStore.setState({ fileList: originalFileList });
    }
  });

  it("PDF 填写表单：读取表单字段并填充字段模板/追加字段", async () => {
    formFieldsMock.mockResolvedValue({
      ok: true,
      fields: [
        { name: "name", type: "text", value: "张三" },
        { name: "agree", type: "checkbox", value: true },
      ],
    });
    useOfficeStore.setState({
      editSessions: {
        "report.pdf": {
          id: "pdf-sess-1",
          filePath: "/docs/report.pdf",
          fileName: "report.pdf",
          format: "pdf",
          draftPath: "/output/.office-drafts/pdf-sess-1/report.pdf",
          draftRelativePath: ".office-drafts/pdf-sess-1/report.pdf",
          revision: 1,
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          operations: [],
        },
      },
    });
    render(
      <OfficeEditToolbar fileName="report.pdf" filePath="/docs/report.pdf" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-pdfFillForm"));
    fireEvent.click(screen.getByTestId("office-edit-pdf-fetch-fields"));
    await waitFor(() =>
      expect(screen.getByTestId("office-edit-pdf-fields")).toBeTruthy(),
    );
    expect(formFieldsMock).toHaveBeenCalledWith("pdf-sess-1");

    const fieldsInput = screen.getByTestId(
      "office-edit-field-fields",
    ) as HTMLTextAreaElement;
    expect(JSON.parse(fieldsInput.value)).toEqual({
      name: "张三",
      agree: true,
    });
    fireEvent.change(
      screen.getByTestId("office-edit-pdf-field-control-name"),
      { target: { value: "李四" } },
    );
    expect(JSON.parse(fieldsInput.value)).toEqual({
      name: "李四",
      agree: true,
    });
    fireEvent.click(
      screen.getByTestId("office-edit-pdf-field-control-agree"),
    );
    expect(JSON.parse(fieldsInput.value)).toEqual({
      name: "李四",
      agree: false,
    });
    fireEvent.click(screen.getByTestId("office-edit-pdf-fill-template"));
    expect(JSON.parse(fieldsInput.value)).toEqual({
      name: "张三",
      agree: true,
    });
    fireEvent.change(fieldsInput, { target: { value: "{}" } });
    fireEvent.click(screen.getByTestId("office-edit-pdf-field-name"));
    expect(JSON.parse(fieldsInput.value)).toEqual({ name: "张三" });
  });

  it("PDF 填写表单：多选列表字段渲染多选控件并写入数组值", async () => {
    formFieldsMock.mockResolvedValue({
      ok: true,
      fields: [
        {
          name: "tags",
          type: "optionList",
          value: ["A"],
          options: ["A", "B", "C"],
        },
      ],
    });
    useOfficeStore.setState({
      editSessions: {
        "report.pdf": {
          id: "pdf-sess-tags",
          filePath: "/docs/report.pdf",
          fileName: "report.pdf",
          format: "pdf",
          draftPath: "/output/.office-drafts/pdf-sess-tags/report.pdf",
          draftRelativePath: ".office-drafts/pdf-sess-tags/report.pdf",
          revision: 0,
          status: "active",
          createdAt: 1,
          updatedAt: 1,
          operations: [],
        },
      },
    });
    render(
      <OfficeEditToolbar fileName="report.pdf" filePath="/docs/report.pdf" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-pdfFillForm"));
    fireEvent.click(screen.getByTestId("office-edit-pdf-fetch-fields"));
    const fieldsInput = (await screen.findByTestId(
      "office-edit-field-fields",
    )) as HTMLTextAreaElement;
    await waitFor(() =>
      expect(JSON.parse(fieldsInput.value)).toEqual({ tags: ["A"] }),
    );
    const select = screen.getByTestId(
      "office-edit-pdf-field-control-tags",
    ) as HTMLSelectElement;
    expect(select.multiple).toBe(true);
    select.options[1]!.selected = true;
    fireEvent.change(select);
    expect(JSON.parse(fieldsInput.value)).toEqual({
      tags: ["A", "B"],
    });
  });

  it("PDF：旋转与添加水印提交 action 风格草稿操作", async () => {
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/report.pdf",
      output: "PDF 草稿已更新",
    });
    render(
      <OfficeEditToolbar fileName="report.pdf" filePath="/docs/report.pdf" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-pdfRotate"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() =>
      expect(editDocMock).toHaveBeenCalledWith("/docs/report.pdf", {
        action: "rotate",
        pages: "all",
        rotation: 90,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("office-edit-form")).toBeNull(),
    );

    fireEvent.click(screen.getByTestId("office-edit-pdfWatermark"));
    fireEvent.change(screen.getByTestId("office-edit-field-text"), {
      target: { value: "DRAFT" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() =>
      expect(editDocMock).toHaveBeenLastCalledWith("/docs/report.pdf", {
        action: "watermark",
        text: "DRAFT",
        pages: "all",
        font_size: 48,
        opacity: 0.15,
        rotation: 45,
        color: "#808080",
      }),
    );
  });

  it("图标式分组工具栏面板：按钮以图标呈现并带无障碍标签", () => {
    render(<OfficeEditToolbar fileName="report.docx" />);
    expect(screen.getByRole("toolbar", { name: "编辑工具栏" })).toBeTruthy();
    expect(screen.getByTestId("office-edit-group-text")).toBeTruthy();
    expect(screen.getByTestId("office-edit-group-table")).toBeTruthy();
    const button = screen.getByTestId("office-edit-formatParagraph");
    expect(button.getAttribute("aria-label")).toBeTruthy();
    expect(button.getAttribute("title")).toBeTruthy();
    expect(button.querySelector("svg")).toBeTruthy();
    expect(button.textContent).toBe("");
  });

  it("xlsx：按单元格/行列/工作表/模板分组展示图标", () => {
    render(<OfficeEditToolbar fileName="数据.xlsx" />);
    for (const group of ["cells", "rowsCols", "sheet", "template"]) {
      expect(screen.getByTestId(`office-edit-group-${group}`)).toBeTruthy();
    }
    expect(
      screen.getByTestId("office-edit-setFormula").querySelector("svg"),
    ).toBeTruthy();
  });

  it("docx：段落格式按当前锚点预填段号，直接提交调用编辑接口", async () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "docx", page: 1, paragraphIndex: 1 },
    });
    const onEdited = vi.fn();
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/report.docx",
      output: "已覆盖原文件执行 format_paragraph：/docs/report.docx",
    });
    render(
      <OfficeEditToolbar
        fileName="report.docx"
        filePath="/docs/report.docx"
        onEdited={onEdited}
      />,
    );

    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    expect(screen.getByTestId("office-edit-form")).toBeTruthy();
    const paragraphInput = screen.getByTestId(
      "office-edit-field-paragraph",
    ) as HTMLInputElement;
    expect(paragraphInput.value).toBe("2");
    fireEvent.change(screen.getByTestId("office-edit-field-bold"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));

    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[2]",
      props: { bold: true },
    });
    await waitFor(() =>
      expect(onEdited).toHaveBeenCalledWith("/docs/report.docx"),
    );
    expect(screen.queryByTestId("office-edit-form")).toBeNull();
    expect(screen.getByTestId("office-edit-success")).toBeTruthy();
  });

  it("xlsx：公式按当前选区预填工作表与单元格", async () => {
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "B2",
      },
    });
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );

    fireEvent.click(screen.getByTestId("office-edit-setFormula"));
    expect(
      (screen.getByTestId("office-edit-field-sheet") as HTMLInputElement).value,
    ).toBe("数据");
    expect(
      (screen.getByTestId("office-edit-field-cell") as HTMLInputElement).value,
    ).toBe("B2");
    fireEvent.change(screen.getByTestId("office-edit-field-formula"), {
      target: { value: "=SUM(A1:A2)" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));

    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_formula",
      path: "/数据/B2",
      props: { formula: "=SUM(A1:A2)" },
    });
  });

  it("pptx：演讲者备注按当前页码预填并提交", async () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );

    fireEvent.click(screen.getByTestId("office-edit-slideNotes"));
    expect(
      (screen.getByTestId("office-edit-field-slide") as HTMLInputElement).value,
    ).toBe("2");
    fireEvent.change(screen.getByTestId("office-edit-field-text"), {
      target: { value: "重点说明" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));

    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "slide_notes",
      props: { index: 2, text: "重点说明" },
    });
  });

  it("docx：追加段落与删除段落提交 add/remove", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );

    fireEvent.click(screen.getByTestId("office-edit-appendParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-text"), {
      target: { value: "新段落内容" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "add",
      parent: "/body",
      type: "p",
      props: { text: "新段落内容" },
    });

    fireEvent.click(screen.getByTestId("office-edit-deleteParagraph"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(2));
    expect(editDocMock).toHaveBeenLastCalledWith("/docs/report.docx", {
      op: "remove",
      path: "/body/p[1]",
    });
  });

  it("xlsx：清空区域与跨格式替换文本", async () => {
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );

    fireEvent.click(screen.getByTestId("office-edit-clearRange"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "clear_range",
      props: { range: "A1:B2", sheet: "数据" },
    });

    fireEvent.click(screen.getByTestId("office-edit-replaceText"));
    fireEvent.change(screen.getByTestId("office-edit-field-find"), {
      target: { value: "旧值" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-replace"), {
      target: { value: "新值" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(2));
    expect(editDocMock).toHaveBeenLastCalledWith("/docs/数据.xlsx", {
      op: "find_replace",
      props: { find: "旧值", replace: "新值" },
    });
  });

  it("pptx：插入文本框与删除形状", async () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    expect(screen.getByTestId("office-edit-group-shape")).toBeTruthy();

    fireEvent.click(screen.getByTestId("office-edit-addTextbox"));
    fireEvent.change(screen.getByTestId("office-edit-field-text"), {
      target: { value: "文本框内容" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-x"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-width"), {
      target: { value: "2.5cm" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "add",
      parent: "/slide[2]",
      type: "textbox",
      props: { text: "文本框内容", x: 1, width: "2.5cm" },
    });

    fireEvent.click(screen.getByTestId("office-edit-deleteShape"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(2));
    expect(editDocMock).toHaveBeenLastCalledWith("/docs/演示.pptx", {
      op: "remove",
      path: "/slide[2]/shape[1]",
    });
  });

  it("docx 段落缩进与 pptx 形状填充/轮廓字段提交", async () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "docx", page: 1, paragraphIndex: 0 },
    });
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-left_indent"), {
      target: { value: "1" },
    });
    fireEvent.change(
      screen.getByTestId("office-edit-field-first_line_indent"),
      { target: { value: "-0.5" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { left_indent: 1, first_line_indent: -0.5 },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-fill_color"), {
      target: { value: "#FFE699" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-line_color"), {
      target: { value: "#FF0000" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-line_width"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: {
        fill_color: "#FFE699",
        line_color: "#FF0000",
        line_width: 2,
      },
    });
  });

  it("docx 表格单元格样式与 pptx 形状位置尺寸字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableCell"));
    fireEvent.change(screen.getByTestId("office-edit-field-fill_color"), {
      target: { value: "#FFE699" },
    });
    fireEvent.change(
      screen.getByTestId("office-edit-field-vertical_alignment"),
      { target: { value: "center" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table_cell",
      path: "/body/tbl[1]/row[1]/cell[1]",
      props: { fill_color: "#FFE699", vertical_alignment: "center" },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-x"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-y"), {
      target: { value: "2.5cm" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-width"), {
      target: { value: "4" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-height"), {
      target: { value: "3in" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { x: "1", y: "2.5cm", width: "4", height: "3in" },
    });
  });

  it("字符样式、形状旋转翻转与工作表标签颜色字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-strike"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-highlight_color"), {
      target: { value: "#FFE699" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { strike: true, highlight_color: "#FFE699" },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    const pptxView = render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-rotation"), {
      target: { value: "90" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-flip_h"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { rotation: 90, flip_h: true },
    });
    pptxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetTabColor"));
    fireEvent.change(screen.getByTestId("office-edit-field-color"), {
      target: { value: "#FFE699" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_tab_color",
      props: { sheet: "数据", color: "#FFE699" },
    });
  });

  it("表格行高、工作表可见性与幻灯片隐显字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableRowHeight"));
    fireEvent.change(screen.getByTestId("office-edit-field-height"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-rule"), {
      target: { value: "exact" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "set_table_row_height",
      path: "/body/tbl[1]/row[1]",
      props: { height: 1, rule: "exact" },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetVisibility"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_visibility",
      props: { sheet: "数据", hidden: true },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-slideHidden"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "slide_hidden",
      props: { index: 2, hidden: true },
    });
  });

  it("单元格边框与形状线型/文本锚点字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableCell"));
    fireEvent.change(screen.getByTestId("office-edit-field-border_style"), {
      target: { value: "single" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-border_color"), {
      target: { value: "#FF0000" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-border_size"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table_cell",
      path: "/body/tbl[1]/row[1]/cell[1]",
      props: {
        border_style: "single",
        border_color: "#FF0000",
        border_size: 2,
      },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-line_dash"), {
      target: { value: "dash" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-text_anchor"), {
      target: { value: "middle" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { line_dash: "dash", text_anchor: "middle" },
    });
  });

  it("单元格水平对齐、工作表视图与幻灯片切换字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableCell"));
    fireEvent.change(
      screen.getByTestId("office-edit-field-horizontal_alignment"),
      { target: { value: "center" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table_cell",
      path: "/body/tbl[1]/row[1]/cell[1]",
      props: { horizontal_alignment: "center" },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetView"));
    fireEvent.change(screen.getByTestId("office-edit-field-show_gridlines"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-zoom"), {
      target: { value: "125" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_view",
      props: { sheet: "数据", show_gridlines: true, zoom: 125 },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-slideTransition"));
    fireEvent.change(screen.getByTestId("office-edit-field-type"), {
      target: { value: "wipe" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-speed"), {
      target: { value: "fast" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "slide_transition",
      props: { index: 2, type: "wipe", speed: "fast" },
    });
  });

  it("段落底纹/分页、工作表页面设置与形状阴影字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-paragraph_shading"), {
      target: { value: "#FFE699" },
    });
    fireEvent.change(
      screen.getByTestId("office-edit-field-page_break_before"),
      { target: { value: "true" } },
    );
    fireEvent.change(screen.getByTestId("office-edit-field-keep_with_next"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: {
        paragraph_shading: "#FFE699",
        page_break_before: true,
        keep_with_next: true,
      },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-orientation"), {
      target: { value: "landscape" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-paper_size"), {
      target: { value: "A4" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-margin_top"), {
      target: { value: "2.5" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: {
        sheet: "数据",
        paper_size: "A4",
        orientation: "landscape",
        margin_top: 2.5,
      },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-shadow"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-shadow_color"), {
      target: { value: "#FF0000" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { shadow: true, shadow_color: "#FF0000" },
    });
  });

  it("段落边框、单元格删除线/旋转与形状透明度字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(
      screen.getByTestId("office-edit-field-paragraph_border_style"),
      { target: { value: "single" } },
    );
    fireEvent.change(
      screen.getByTestId("office-edit-field-paragraph_border_color"),
      { target: { value: "#FF0000" } },
    );
    fireEvent.change(
      screen.getByTestId("office-edit-field-paragraph_border_size"),
      { target: { value: "2" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: {
        paragraph_border_style: "single",
        paragraph_border_color: "#FF0000",
        paragraph_border_size: 2,
      },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatCells"));
    fireEvent.change(screen.getByTestId("office-edit-field-strike"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-text_rotation"), {
      target: { value: "45" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "format_cells",
      props: {
        range: "A1",
        sheet: "数据",
        strike: true,
        text_rotation: 45,
      },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(
      screen.getByTestId("office-edit-field-fill_transparency"),
      { target: { value: "35" } },
    );
    fireEvent.change(
      screen.getByTestId("office-edit-field-line_transparency"),
      { target: { value: "15" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { fill_transparency: 35, line_transparency: 15 },
    });
  });

  it("单元格内边距、数据验证与形状换行/箭头字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableCell"));
    fireEvent.change(screen.getByTestId("office-edit-field-margin_top"), {
      target: { value: "0.2" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-margin_left"), {
      target: { value: "0.1" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table_cell",
      path: "/body/tbl[1]/row[1]/cell[1]",
      props: { margin_top: 0.2, margin_left: 0.1 },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:A5",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-dataValidation"));
    fireEvent.change(screen.getByTestId("office-edit-field-values"), {
      target: { value: "是,否" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-allow_blank"), {
      target: { value: "false" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_data_validation",
      props: {
        sheet: "数据",
        range: "A1:A5",
        values: ["是", "否"],
        allow_blank: false,
      },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-line_head_arrow"), {
      target: { value: "triangle" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-line_tail_arrow"), {
      target: { value: "arrow" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-text_wrap"), {
      target: { value: "none" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: {
        line_head_arrow: "triangle",
        line_tail_arrow: "arrow",
        text_wrap: "none",
      },
    });
  });

  it("表格对齐/首行重复、适配缩放与复制形状字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableFormat"));
    fireEvent.change(screen.getByTestId("office-edit-field-alignment"), {
      target: { value: "center" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-repeat_header"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table",
      path: "/body/tbl[1]",
      props: { alignment: "center", repeat_header: true },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-fit_to_width"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-fit_to_height"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: { sheet: "数据", fit_to_width: 1, fit_to_height: 2 },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-shapeDuplicate"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "shape_duplicate",
      props: { slide: 2, shape: 1 },
    });
  });

  it("字符上下标、单元格锁定/工作表保护与插入形状字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-vertical_align"), {
      target: { value: "superscript" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { vertical_align: "superscript" },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatCells"));
    fireEvent.change(screen.getByTestId("office-edit-field-locked"), {
      target: { value: "false" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "format_cells",
      props: { range: "A1", sheet: "数据", locked: false },
    });

    fireEvent.click(screen.getByTestId("office-edit-sheetProtection"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(2));
    expect(editDocMock).toHaveBeenLastCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_protection",
      props: { sheet: "数据", protected: true },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-shapeAdd"));
    fireEvent.change(screen.getByTestId("office-edit-field-preset"), {
      target: { value: "ellipse" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-text"), {
      target: { value: "说明" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-width"), {
      target: { value: "2in" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-fill_color"), {
      target: { value: "#FF0000" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "shape_add",
      props: {
        slide: 2,
        preset: "ellipse",
        text: "说明",
        width: "2in",
        fill_color: "#FF0000",
      },
    });
  });

  it("表格行不跨页、页眉页脚与形状叠放顺序字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableFormat"));
    fireEvent.change(screen.getByTestId("office-edit-field-cant_split_rows"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table",
      path: "/body/tbl[1]",
      props: { cant_split_rows: true },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-header"), {
      target: { value: "标题" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-footer"), {
      target: { value: "页脚" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: { sheet: "数据", header: "标题", footer: "页脚" },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-shapeOrder"));
    fireEvent.change(screen.getByTestId("office-edit-field-direction"), {
      target: { value: "forward" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "shape_order",
      props: { slide: 2, shape: 1, direction: "forward" },
    });
  });

  it("插入行列、缩进/缩小填充与切换方向字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableRows"));
    fireEvent.change(screen.getByTestId("office-edit-field-mode"), {
      target: { value: "insertRow" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-index"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-values"), {
      target: { value: "X,Y" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "add",
      parent: "/body/tbl[1]",
      type: "row",
      props: { values: ["X", "Y"], index: 2 },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatCells"));
    fireEvent.change(screen.getByTestId("office-edit-field-indent"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-shrink_to_fit"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "format_cells",
      props: {
        range: "A1",
        sheet: "数据",
        indent: 2,
        shrink_to_fit: true,
      },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-slideTransition"));
    fireEvent.change(screen.getByTestId("office-edit-field-type"), {
      target: { value: "push" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-direction"), {
      target: { value: "up" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "slide_transition",
      props: { index: 2, type: "push", direction: "up" },
    });
  });

  it("大小写、打印选项与文本方向字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-all_caps"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { all_caps: true },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-print_gridlines"), {
      target: { value: "true" },
    });
    fireEvent.change(
      screen.getByTestId("office-edit-field-center_horizontally"),
      { target: { value: "true" } },
    );
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: {
        sheet: "数据",
        print_gridlines: true,
        center_horizontally: true,
      },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-text_direction"), {
      target: { value: "vertical" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { text_direction: "vertical" },
    });
  });

  it("行距规则、缩放比例与形状名称/替代文字字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(
      screen.getByTestId("office-edit-field-line_spacing_rule"),
      { target: { value: "exact" } },
    );
    fireEvent.change(screen.getByTestId("office-edit-field-line_spacing"), {
      target: { value: "24" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { line_spacing_rule: "exact", line_spacing: 24 },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-scale"), {
      target: { value: "80" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: { sheet: "数据", scale: 80 },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-shape_name"), {
      target: { value: "标题" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-alt_text"), {
      target: { value: "说明" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { shape_name: "标题", alt_text: "说明" },
    });
  });

  it("字符间距、页眉页脚边距与文本删除线/高亮字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    fireEvent.change(screen.getByTestId("office-edit-field-letter_spacing"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_paragraph",
      path: "/body/p[1]",
      props: { letter_spacing: 1.5 },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-sheetPageSetup"));
    fireEvent.change(screen.getByTestId("office-edit-field-margin_header"), {
      target: { value: "1.5" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-margin_footer"), {
      target: { value: "2" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "set_sheet_page_setup",
      props: { sheet: "数据", margin_header: 1.5, margin_footer: 2 },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-strike"), {
      target: { value: "true" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-highlight_color"), {
      target: { value: "#FFFF00" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { strike: true, highlight_color: "#FFFF00" },
    });
  });

  it("表格边框、隐藏公式与文本大小写字段提交", async () => {
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/report.docx" });
    const docxView = render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-tableFormat"));
    fireEvent.change(screen.getByTestId("office-edit-field-border_style"), {
      target: { value: "single" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-border_color"), {
      target: { value: "#4472C4" },
    });
    fireEvent.change(screen.getByTestId("office-edit-field-border_size"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/report.docx", {
      op: "format_table",
      path: "/body/tbl[1]",
      props: {
        border_style: "single",
        border_color: "#4472C4",
        border_size: 1.5,
      },
    });
    docxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/数据.xlsx" });
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1",
        activeCell: "A1",
      },
    });
    const xlsxView = render(
      <OfficeEditToolbar fileName="数据.xlsx" filePath="/docs/数据.xlsx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatCells"));
    fireEvent.change(screen.getByTestId("office-edit-field-formula_hidden"), {
      target: { value: "true" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/数据.xlsx", {
      op: "format_cells",
      props: { range: "A1", sheet: "数据", formula_hidden: true },
    });
    xlsxView.unmount();

    editDocMock.mockReset();
    editDocMock.mockResolvedValue({ ok: true, filePath: "/docs/演示.pptx" });
    render(
      <OfficeEditToolbar fileName="演示.pptx" filePath="/docs/演示.pptx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-formatShape"));
    fireEvent.change(screen.getByTestId("office-edit-field-text_case"), {
      target: { value: "all" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() => expect(editDocMock).toHaveBeenCalledTimes(1));
    expect(editDocMock).toHaveBeenCalledWith("/docs/演示.pptx", {
      op: "format_shape",
      path: "/slide[1]/shape[1]",
      props: { text_case: "all" },
    });
  });

  it("接口失败时展示错误并通知调用方，弹层保持打开", async () => {
    const onError = vi.fn();
    editDocMock.mockResolvedValue({
      ok: false,
      error: "文件已被外部修改，请刷新后重试",
    });
    render(<OfficeEditToolbar fileName="report.docx" onError={onError} />);

    fireEvent.click(screen.getByTestId("office-edit-pageBreak"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));

    await waitFor(() =>
      expect(screen.getByTestId("office-edit-error")).toHaveTextContent(
        "文件已被外部修改，请刷新后重试",
      ),
    );
    expect(onError).toHaveBeenCalledWith("文件已被外部修改，请刷新后重试");
    expect(screen.getByTestId("office-edit-form")).toBeTruthy();
  });

  it("本地参数校验失败不发请求（模板数据非法 JSON）", () => {
    render(<OfficeEditToolbar fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-edit-fillTemplate"));
    fireEvent.change(screen.getByTestId("office-edit-field-data"), {
      target: { value: "{bad" },
    });
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    expect(screen.getByTestId("office-edit-error")).toBeTruthy();
    expect(editDocMock).not.toHaveBeenCalled();
  });

  it("编辑结果携带草稿会话时写入 store 以切换预览到草稿", async () => {
    editDocMock.mockResolvedValue({
      ok: true,
      filePath: "/docs/report.docx",
      output: "已在共享草稿应用",
      session: {
        id: "sess-1",
        filePath: "/docs/report.docx",
        fileName: "report.docx",
        format: "docx",
        draftPath: "/output/.office-drafts/sess-1/report.docx",
        draftRelativePath: ".office-drafts/sess-1/report.docx",
        revision: 1,
        status: "active",
        createdAt: 1000,
        updatedAt: 1001,
        operations: [],
      },
    });
    render(
      <OfficeEditToolbar fileName="report.docx" filePath="/docs/report.docx" />,
    );
    fireEvent.click(screen.getByTestId("office-edit-pageBreak"));
    fireEvent.click(screen.getByTestId("office-edit-submit"));
    await waitFor(() =>
      expect(useOfficeStore.getState().editSessions["report.docx"]).toBeTruthy(),
    );
    const stored = useOfficeStore.getState().editSessions["report.docx"];
    expect(stored?.revision).toBe(1);
    expect(stored?.draftRelativePath).toBe(
      ".office-drafts/sess-1/report.docx",
    );
  });

  it("点击外部或按 Esc 关闭弹层", () => {
    render(<OfficeEditToolbar fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-edit-pageSetup"));
    expect(screen.getByTestId("office-edit-form")).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId("office-edit-form"));
    expect(screen.getByTestId("office-edit-form")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("office-edit-form")).toBeNull();

    fireEvent.click(screen.getByTestId("office-edit-pageSetup"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("office-edit-form")).toBeNull();
  });
});
