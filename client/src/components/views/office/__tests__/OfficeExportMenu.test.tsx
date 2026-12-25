import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const exportMock = vi.hoisted(() => vi.fn());
const printMock = vi.hoisted(() => vi.fn());

vi.mock("../officeDownload", () => ({
  exportOfficeDoc: exportMock,
  printOfficeDoc: printMock,
  getOfficeExportFormats: (name: string) =>
    name.endsWith(".docx") ? ["pdf", "png", "docx", "txt"] : [],
}));

import { OfficeExportMenu } from "../OfficeExportMenu";

describe("OfficeExportMenu 打印/导出按钮组", () => {
  beforeEach(() => {
    exportMock.mockReset();
    printMock.mockReset();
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
    await waitFor(() => expect(exportMock).toHaveBeenCalledWith("report.docx", "pdf"));
  });

  it("打印失败时回传后端错误信息", async () => {
    printMock.mockResolvedValue({ ok: false, message: "未找到 LibreOffice" });
    const onError = vi.fn();
    render(<OfficeExportMenu fileName="report.docx" onError={onError} />);
    fireEvent.click(screen.getByTestId("office-print-btn"));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("未找到 LibreOffice"),
    );
  });

  it("不支持的扩展名不渲染按钮", () => {
    const { container } = render(<OfficeExportMenu fileName="archive.zip" />);
    expect(container.firstChild).toBeNull();
  });
});
