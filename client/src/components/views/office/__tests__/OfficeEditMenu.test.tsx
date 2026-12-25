import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useOfficeStore } from "../../../../stores/officeStore";
import { OfficeEditMenu } from "../OfficeEditMenu";

function mountChatInput(): HTMLTextAreaElement {
  const input = document.createElement("textarea");
  input.setAttribute("data-office-chat-input", "");
  document.body.appendChild(input);
  return input;
}

describe("OfficeEditMenu 工具栏编辑菜单", () => {
  let input: HTMLTextAreaElement | null = null;

  beforeEach(() => {
    input = mountChatInput();
    useOfficeStore.setState({ previewAnchor: null });
  });

  afterEach(() => {
    cleanup();
    input?.remove();
    input = null;
    vi.restoreAllMocks();
  });

  it("仅 Office 三件套显示编辑菜单", () => {
    const view = render(<OfficeEditMenu fileName="report.pdf" />);
    expect(screen.queryByTestId("office-edit-menu")).toBeNull();
    view.unmount();

    render(<OfficeEditMenu fileName="report.docx" />);
    expect(screen.getByTestId("office-edit-menu-btn")).toBeTruthy();
  });

  it("docx：点击动作填入含文件与段号的编辑指令", () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "docx", page: 1, paragraphIndex: 1 },
    });
    render(<OfficeEditMenu fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-edit-menu-btn"));
    expect(screen.getByTestId("office-edit-menu-list")).toBeTruthy();
    for (const key of [
      "replaceText",
      "formatParagraph",
      "headerFooter",
      "addTable",
      "tableRows",
      "pageBreak",
      "mergeTableCells",
      "pageSetup",
      "metadata",
      "fillTemplate",
    ]) {
      expect(screen.getByTestId(`office-edit-${key}`)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("office-edit-formatParagraph"));
    expect(screen.queryByTestId("office-edit-menu-list")).toBeNull();
    const prompt = input?.value ?? "";
    expect(prompt).toContain("report.docx");
    expect(prompt).toContain("2");
    expect(document.activeElement).toBe(input);
  });

  it("xlsx：点击动作填入含当前选区范围的编辑指令", () => {
    useOfficeStore.setState({
      previewAnchor: {
        kind: "xlsx",
        sheetIndex: 0,
        sheetName: "数据",
        range: "A1:B2",
        activeCell: "A1",
      },
    });
    render(<OfficeEditMenu fileName="数据.xlsx" />);
    fireEvent.click(screen.getByTestId("office-edit-menu-btn"));
    expect(screen.getByTestId("office-edit-mergeCells")).toBeTruthy();
    expect(screen.getByTestId("office-edit-setFormula")).toBeTruthy();
    expect(screen.getByTestId("office-edit-insertRows")).toBeTruthy();
    expect(screen.getByTestId("office-edit-deleteRows")).toBeTruthy();
    expect(screen.getByTestId("office-edit-insertColumns")).toBeTruthy();
    expect(screen.getByTestId("office-edit-deleteColumns")).toBeTruthy();
    expect(screen.getByTestId("office-edit-hideRowsCols")).toBeTruthy();
    expect(screen.getByTestId("office-edit-sheetManage")).toBeTruthy();
    fireEvent.click(screen.getByTestId("office-edit-formatCells"));
    const prompt = input?.value ?? "";
    expect(prompt).toContain("数据.xlsx");
    expect(prompt).toContain("数据!A1:B2");
    expect(screen.queryByTestId("office-edit-menu-list")).toBeNull();
  });

  it("pptx：点击动作填入含当前页码的编辑指令", () => {
    useOfficeStore.setState({
      previewAnchor: { kind: "pptx", slideIndex: 1, slideCount: 3 },
    });
    render(<OfficeEditMenu fileName="演示.pptx" />);
    fireEvent.click(screen.getByTestId("office-edit-menu-btn"));
    expect(screen.getByTestId("office-edit-slideNotes")).toBeTruthy();
    expect(screen.getByTestId("office-edit-formatShape")).toBeTruthy();
    expect(screen.getByTestId("office-edit-slideAdd")).toBeTruthy();
    expect(screen.getByTestId("office-edit-slideBackground")).toBeTruthy();
    expect(screen.getByTestId("office-edit-slideSize")).toBeTruthy();
    fireEvent.click(screen.getByTestId("office-edit-slideNotes"));
    const prompt = input?.value ?? "";
    expect(prompt).toContain("演示.pptx");
    expect(prompt).toContain("2");
    expect(screen.queryByTestId("office-edit-menu-list")).toBeNull();
  });

  it("点击外部或按 Esc 关闭菜单，点击菜单内部不关闭", () => {
    render(<OfficeEditMenu fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-edit-menu-btn"));
    fireEvent.mouseDown(screen.getByTestId("office-edit-menu-list"));
    expect(screen.getByTestId("office-edit-menu-list")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("office-edit-menu-list")).toBeNull();

    fireEvent.click(screen.getByTestId("office-edit-menu-btn"));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("office-edit-menu-list")).toBeNull();
  });
});
