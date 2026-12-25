/**
 * OfficePrintView — 高保真打印视图（阶段 1 边界补齐）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const printDocMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../services/officeApi", () => ({
  officeApi: { printDoc: printDocMock },
}));

import { OfficePrintView } from "../OfficePrintView";

describe("OfficePrintView", () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const createSpy = vi.fn(() => "blob:print-1");
  const revokeSpy = vi.fn();

  beforeEach(() => {
    printDocMock.mockReset();
    createSpy.mockClear();
    revokeSpy.mockClear();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createSpy,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeSpy,
    });
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: originalCreate,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: originalRevoke,
    });
  });

  it("请求服务端打印 PDF 并内联展示，卸载时回收 URL", async () => {
    printDocMock.mockResolvedValue({
      ok: true,
      data: new Blob(["pdf-bytes"], { type: "application/pdf" }),
    });
    const { unmount } = render(<OfficePrintView fileName="report.docx" />);
    expect(screen.getByTestId("print-view-loading")).toBeTruthy();

    await waitFor(() =>
      expect(screen.getByTestId("print-view-frame")).toBeTruthy(),
    );
    expect(printDocMock).toHaveBeenCalledWith("report.docx");
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId("print-view-frame").getAttribute("src"),
    ).toBe("blob:print-1");

    unmount();
    expect(revokeSpy).toHaveBeenCalledWith("blob:print-1");
  });

  it("后端失败如实展示错误并可重试成功", async () => {
    printDocMock.mockResolvedValueOnce({
      ok: false,
      error: { code: 503, message: "未找到 LibreOffice" },
    });
    printDocMock.mockResolvedValueOnce({
      ok: true,
      data: new Blob(["pdf"]),
    });
    render(<OfficePrintView fileName="report.docx" />);

    await waitFor(() =>
      expect(screen.getByTestId("print-view-error")).toHaveTextContent(
        "未找到 LibreOffice",
      ),
    );
    fireEvent.click(screen.getByTestId("print-view-retry"));
    await waitFor(() =>
      expect(screen.getByTestId("print-view-frame")).toBeTruthy(),
    );
    expect(printDocMock).toHaveBeenCalledTimes(2);
  });
});
