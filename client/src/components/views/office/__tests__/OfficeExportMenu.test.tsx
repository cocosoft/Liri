import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const exportMock = vi.hoisted(() => vi.fn());
const persistMock = vi.hoisted(() => vi.fn());
const printMock = vi.hoisted(() => vi.fn());

vi.mock("../officeDownload", () => ({
  exportOfficeDoc: exportMock,
  exportOfficeDocToOutput: persistMock,
  printOfficeDoc: printMock,
  getOfficeExportFormats: (name: string) =>
    name.endsWith(".docx")
      ? ["pdf", "png", "docx", "txt"]
      : name.endsWith(".xlsx")
        ? ["pdf", "png", "xlsx", "csv"]
        : [],
}));

import { useOfficeStore } from "../../../../stores/officeStore";
import { OfficeExportMenu } from "../OfficeExportMenu";

describe("OfficeExportMenu 打印/导出按钮组", () => {
  beforeEach(() => {
    exportMock.mockReset();
    persistMock.mockReset();
    printMock.mockReset();
    useOfficeStore.setState({ previewAnchor: null });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("按文件类型展示格式菜单并在选择后调用导出", async () => {
    exportMock.mockResolvedValue({ ok: true });
    render(<OfficeExportMenu fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-export-btn"));
    expect(screen.getByTestId("office-export-pdf")).toBeTruthy();
    expect(screen.queryByTestId("office-export-xlsx")).toBeNull();
    fireEvent.click(screen.getByTestId("office-export-pdf"));
    await waitFor(() =>
      expect(exportMock).toHaveBeenCalledWith("report.docx", "pdf"),
    );
  });

  it("打印失败时回传后端错误信息", async () => {
    printMock.mockResolvedValue({ ok: false, message: "未找到 LibreOffice" });
    const onError = vi.fn();
    render(<OfficeExportMenu fileName="report.docx" onError={onError} />);
    fireEvent.click(screen.getByTestId("office-print-btn"));
    expect(screen.getByTestId("office-print-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("office-print-confirm"));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("未找到 LibreOffice"),
    );
    expect(printMock).toHaveBeenCalledWith("report.docx", {});
  });

  it("输入页码范围后按 pages 调用打印并关闭弹层", async () => {
    printMock.mockResolvedValue({ ok: true });
    render(<OfficeExportMenu fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-print-btn"));
    fireEvent.change(screen.getByTestId("office-print-pages-input"), {
      target: { value: " 1-3 " },
    });
    fireEvent.click(screen.getByTestId("office-print-confirm"));
    await waitFor(() =>
      expect(printMock).toHaveBeenCalledWith("report.docx", {
        pages: "1-3",
      }),
    );
    expect(screen.queryByTestId("office-print-menu")).toBeNull();
  });

  it("CSV 导出前弹出工作表选项并预填当前工作表", async () => {
    exportMock.mockResolvedValue({ ok: true });
    useOfficeStore.setState({
      previewAnchor: { kind: "xlsx", sheetIndex: 1, sheetName: "汇总" },
    });
    render(<OfficeExportMenu fileName="report.xlsx" />);
    fireEvent.click(screen.getByTestId("office-export-btn"));
    fireEvent.click(screen.getByTestId("office-export-csv"));
    expect(screen.getByTestId("office-export-options")).toBeTruthy();
    const sheetInput = screen.getByTestId(
      "office-export-sheet-input",
    ) as HTMLInputElement;
    expect(sheetInput.value).toBe("汇总");
    fireEvent.click(screen.getByTestId("office-export-confirm"));
    await waitFor(() =>
      expect(exportMock).toHaveBeenCalledWith("report.xlsx", "csv", {
        sheet: "汇总",
      }),
    );
    expect(screen.queryByTestId("office-export-options")).toBeNull();
  });

  it("PNG 导出支持页码/工作表/区域选项；非法页码不发请求", async () => {
    exportMock.mockResolvedValue({ ok: true });
    const onError = vi.fn();
    render(<OfficeExportMenu fileName="report.xlsx" onError={onError} />);
    fireEvent.click(screen.getByTestId("office-export-btn"));
    fireEvent.click(screen.getByTestId("office-export-png"));
    fireEvent.change(screen.getByTestId("office-export-page-input"), {
      target: { value: "2" },
    });
    fireEvent.change(screen.getByTestId("office-export-sheet-input"), {
      target: { value: " 数据 " },
    });
    fireEvent.change(screen.getByTestId("office-export-range-input"), {
      target: { value: "A1:B2" },
    });
    fireEvent.click(screen.getByTestId("office-export-confirm"));
    await waitFor(() =>
      expect(exportMock).toHaveBeenCalledWith("report.xlsx", "png", {
        page: 2,
        sheet: "数据",
        range: "A1:B2",
      }),
    );

    exportMock.mockClear();
    fireEvent.click(screen.getByTestId("office-export-btn"));
    fireEvent.click(screen.getByTestId("office-export-png"));
    fireEvent.change(screen.getByTestId("office-export-page-input"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByTestId("office-export-confirm"));
    expect(onError).toHaveBeenCalledWith("请输入有效的正整数页码");
    expect(exportMock).not.toHaveBeenCalled();
  });

  it("勾选保存到输出目录 ⇒ 调持久化导出并展示路径（#684）", async () => {
    persistMock.mockResolvedValue({
      ok: true,
      file: "report.pdf",
      filePath: "/workspace/output/report.pdf",
      format: "pdf",
      bytes: 123,
    });
    render(<OfficeExportMenu fileName="report.docx" />);
    fireEvent.click(screen.getByTestId("office-export-btn"));
    fireEvent.click(screen.getByTestId("office-export-persist"));
    fireEvent.click(screen.getByTestId("office-export-pdf"));
    await waitFor(() =>
      expect(persistMock).toHaveBeenCalledWith("report.docx", "pdf"),
    );
    expect(exportMock).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("office-export-persist-result").textContent,
    ).toContain("/workspace/output/report.pdf");
  });

  it("持久化导出失败回传错误信息（#684）", async () => {
    persistMock.mockResolvedValue({ ok: false, message: "引擎不可用" });
    const onError = vi.fn();
    render(<OfficeExportMenu fileName="report.docx" onError={onError} />);
    fireEvent.click(screen.getByTestId("office-export-btn"));
    fireEvent.click(screen.getByTestId("office-export-persist"));
    fireEvent.click(screen.getByTestId("office-export-pdf"));
    await waitFor(() => expect(onError).toHaveBeenCalledWith("引擎不可用"));
  });

  it("不支持的扩展名不渲染按钮", () => {
    const { container } = render(<OfficeExportMenu fileName="archive.zip" />);
    expect(container.firstChild).toBeNull();
  });
});
