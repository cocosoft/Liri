// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OfficePreview（聊天文件面板）回归：复用办公模块新渲染器、按绝对路径读取字节、
 * 不写办公预览状态/缓存，旧版 .doc 提示保持不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import * as XLSX from "xlsx";
import type { FilePreview } from "../../../types";

const httpGetMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/httpClient", () => ({
  http: { get: httpGetMock },
}));

const convertToHtmlMock = vi.hoisted(() => vi.fn());
vi.mock("mammoth", () => ({
  default: {
    convertToHtml: convertToHtmlMock,
    images: { imgElement: (fn: unknown) => fn },
  },
}));

import { useOfficeStore } from "../../../stores/officeStore";
import OfficePreview from "../OfficePreview";

function makeOfficeFile(
  name: string,
  type: FilePreview["type"],
): FilePreview {
  return { path: `E:\\docs\\${name}`, name, content: "", type };
}

describe("OfficePreview 聊天面板适配器", () => {
  beforeEach(() => {
    httpGetMock.mockReset();
    convertToHtmlMock.mockReset();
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

  it("docx 走新 DocxRenderer：按路径流式读取，不写办公预览缓存/状态", async () => {
    convertToHtmlMock.mockResolvedValue({
      value: "<h1>聊天文档</h1><p>正文</p>",
    });
    httpGetMock.mockResolvedValue({
      ok: true,
      data: new Blob(["docx-bytes"]),
    });

    const file = makeOfficeFile("demo.docx", "docx");
    render(<OfficePreview file={file} />);

    expect(
      await screen.findByText("聊天文档", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("docx-paper")).toBeInTheDocument();
    expect(httpGetMock).toHaveBeenCalledWith(
      `/api/file/stream?path=${encodeURIComponent(file.path)}`,
      { responseType: "blob" },
    );
    expect(useOfficeStore.getState().previewState).toBe("idle");
    expect(useOfficeStore.getState().previewCache[file.path]).toBeUndefined();
  });

  it("xlsx 走新 XlsxRenderer（工作表 tab + 搜索），不写办公预览状态", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["A1", "B1"]]), "Sheet1");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    httpGetMock.mockResolvedValue({
      ok: true,
      data: new Blob([new Uint8Array(buf)]),
    });

    const file = makeOfficeFile("table.xlsx", "xlsx");
    render(<OfficePreview file={file} />);

    expect(await screen.findByText("A1", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByTestId("xlsx-search-toggle")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Sheet1" })).toBeInTheDocument();
    expect(useOfficeStore.getState().previewState).toBe("idle");
  });

  it("旧版 .doc 给出另存提示，不发起读取", () => {
    render(<OfficePreview file={makeOfficeFile("old.doc", "docx")} />);
    expect(screen.getByText(/旧版 Office 格式/)).toBeInTheDocument();
    expect(httpGetMock).not.toHaveBeenCalled();
  });
});
