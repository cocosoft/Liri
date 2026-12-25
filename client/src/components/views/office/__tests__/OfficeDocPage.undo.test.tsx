/**
 * OfficeDocPage 文件行撤销入口（阶段 2 边界补齐）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const getDocStatusMock = vi.hoisted(() => vi.fn());
const undoDocMock = vi.hoisted(() => vi.fn());

vi.mock("react-router-dom", () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock("../../../../services/officeService", () => ({
  officeService: { getDocStatus: getDocStatusMock },
}));
vi.mock("../../../../services/officeApi", () => ({
  officeApi: {
    undoDoc: undoDocMock,
    renameDoc: vi.fn(),
    deleteDoc: vi.fn(),
  },
}));
vi.mock("../officeDownload", () => ({
  downloadOfficeDoc: vi.fn().mockResolvedValue({ ok: true }),
}));
vi.mock("../OfficeExportMenu", () => ({ OfficeExportMenu: () => null }));
vi.mock("../CreateDocModal", () => ({ default: () => null }));
vi.mock("../RemoteTemplatePanel", () => ({ default: () => null }));

import OfficeDocPage from "../OfficeDocPage";

const DOCS = [
  { name: "report.docx", size: 2048, mtime: 1000, path: "/docs/report.docx" },
  { name: "sheet.xlsx", size: 1024, mtime: 1000 },
  { name: "note.txt", size: 100, mtime: 1000 },
];

function statusResponse() {
  return {
    ok: true,
    data: {
      data: {
        status: "full",
        officeCliInfo: { installed: true },
        templates: [],
        documents: DOCS,
      },
    },
  };
}

describe("OfficeDocPage 文件行撤销入口", () => {
  beforeEach(() => {
    getDocStatusMock.mockReset();
    undoDocMock.mockReset();
    getDocStatusMock.mockResolvedValue(statusResponse());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("仅对 Office 三件套显示撤销按钮；点击按绝对路径撤销并刷新文档状态", async () => {
    undoDocMock.mockResolvedValue({ success: true, restored: true });
    render(<OfficeDocPage />);

    await waitFor(() =>
      expect(screen.getByTestId("doc-undo-report.docx")).toBeTruthy(),
    );
    expect(screen.getByTestId("doc-undo-sheet.xlsx")).toBeTruthy();
    expect(screen.queryByTestId("doc-undo-note.txt")).toBeNull();
    expect(getDocStatusMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("doc-undo-report.docx"));
    await waitFor(() =>
      expect(undoDocMock).toHaveBeenCalledWith("/docs/report.docx"),
    );
    await waitFor(() => expect(getDocStatusMock).toHaveBeenCalledTimes(2));
  });

  it("撤销失败展示错误提示且不重复刷新", async () => {
    undoDocMock.mockResolvedValue({
      ok: false,
      error: { message: "无可用备份" },
    });
    render(<OfficeDocPage />);

    await waitFor(() =>
      expect(screen.getByTestId("doc-undo-sheet.xlsx")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("doc-undo-sheet.xlsx"));
    await waitFor(() =>
      expect(undoDocMock).toHaveBeenCalledWith("sheet.xlsx"),
    );
    await waitFor(() =>
      expect(screen.getByText(/撤销失败（无可用历史备份）/)).toBeTruthy(),
    );
    expect(getDocStatusMock).toHaveBeenCalledTimes(1);
  });
});
