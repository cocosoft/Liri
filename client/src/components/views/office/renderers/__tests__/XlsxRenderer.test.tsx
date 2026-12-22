// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * XlsxRenderer 组件回归：sheet tab 切换、公式栏、单元格选中/复制、缓存命中。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as XLSX from "xlsx";

const downloadMock = vi.hoisted(() => vi.fn());
vi.mock("../../../../../services/officeApi", () => ({
  officeApi: { downloadDoc: downloadMock },
}));

import { useOfficeStore, type FileInfo } from "../../../../../stores/officeStore";
import { XlsxRenderer } from "../XlsxRenderer";

function makeWorkbookBuffer(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ["名称", "金额"],
    ["苹果", ""],
  ]);
  ws["B2"] = { t: "n", v: 12, f: "SUM(10,2)" };
  XLSX.utils.book_append_sheet(wb, ws, "汇总");
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([["明细项"]]),
    "明细",
  );
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

const file: FileInfo = {
  id: "demo.xlsx",
  name: "demo.xlsx",
  size: 1024,
  mtime: 1000,
  path: "/docs/demo.xlsx",
};

describe("XlsxRenderer 表格预览", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    downloadMock.mockReset();
    downloadMock.mockResolvedValue({
      ok: true,
      data: new Blob([makeWorkbookBuffer()]),
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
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

  it("渲染首个 sheet 并可切换工作表 tab", async () => {
    const { container } = render(<XlsxRenderer file={file} />);

    expect(await screen.findByText("苹果")).toBeInTheDocument();
    expect(screen.getByText("汇总")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "汇总" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.click(screen.getByRole("tab", { name: "明细" }));
    expect(screen.getByText("明细项")).toBeInTheDocument();
    expect(screen.queryByText("苹果")).toBeNull();

    // 列标与行号
    expect(container.querySelector("thead")?.textContent).toContain("A");
    expect(container.querySelector("tbody")?.textContent).toContain("1");
  });

  it("点击公式单元格显示只读公式并可复制", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    const formulaCell = container.querySelector('[data-cell="1:1"]')!;
    fireEvent.click(formulaCell);
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );

    fireEvent.click(screen.getByLabelText("复制单元格"));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("12");
    });
    expect(screen.getByRole("status")).toHaveTextContent("已复制");
  });

  it("方向键移动单元格选中", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "ArrowRight" });
    expect(container.querySelector('[data-cell="0:1"]')?.className).toContain(
      "bg-blue-100",
    );
    fireEvent.keyDown(wrap, { key: "ArrowDown" });
    const selected = container.querySelector('[data-cell="1:1"]')!;
    expect(selected.className).toContain("bg-blue-100");
    fireEvent.click(selected);
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );
  });

  it("工作表搜索：命中高亮与计数、自动选中公式单元格、关闭后清理", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(screen.getByTestId("xlsx-search-toggle"));
    const input = screen.getByTestId("xlsx-search-input");
    fireEvent.change(input, { target: { value: "sum(" } });

    expect(screen.getByTestId("xlsx-search-count")).toHaveTextContent("1 / 1");
    const matched = container.querySelector('[data-cell="1:1"]')!;
    expect(matched.getAttribute("data-xlsx-match")).toBe("true");
    expect(matched.className).toContain("bg-blue-100");
    expect(screen.getByTestId("xlsx-formula-value")).toHaveTextContent(
      "=SUM(10,2)",
    );

    fireEvent.change(input, { target: { value: "不存在" } });
    expect(screen.getByTestId("xlsx-search-count")).toHaveTextContent("无结果");
    expect(container.querySelectorAll("[data-xlsx-match]").length).toBe(0);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("xlsx-search-input")).toBeNull();
  });

  it("支持 Shift 点击 / Shift+方向键范围选择，并按 TSV 复制选区", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    const a1 = container.querySelector('[data-cell="0:0"]') as HTMLElement;
    const b2 = container.querySelector('[data-cell="1:1"]') as HTMLElement;

    fireEvent.click(a1);
    fireEvent.click(b2, { shiftKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");
    expect(b2.getAttribute("data-range")).toBe("true");
    expect(b2.className).toContain("bg-blue-50");
    expect(a1.className).toContain("bg-blue-100");

    fireEvent.click(screen.getByLabelText("复制单元格"));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "名称\t金额\n苹果\t12",
      );
    });

    const wrap = a1.closest("div") as HTMLElement;
    fireEvent.click(a1);
    fireEvent.keyDown(wrap, { key: "ArrowRight", shiftKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B1");
    expect(container.querySelector('[data-cell="0:1"]')?.getAttribute("data-range")).toBe(
      "true",
    );
    fireEvent.keyDown(wrap, { key: "c", ctrlKey: true });
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
        "名称\t金额",
      );
    });
  });

  it("点击行列标题选择整列/整行、全选按钮与 Ctrl+A 全选", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(container.querySelector('[data-col-header="0"]')!);
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:A2");
    expect(
      container.querySelector('[data-cell="1:0"]')?.getAttribute("data-range"),
    ).toBe("true");

    fireEvent.click(container.querySelector('[data-row-header="1"]')!);
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A2:B2");
    expect(
      container.querySelector('[data-cell="1:1"]')?.getAttribute("data-range"),
    ).toBe("true");

    fireEvent.click(screen.getByTestId("xlsx-select-all"));
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");

    fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "a", ctrlKey: true });
    expect(screen.getByTestId("xlsx-address")).toHaveTextContent("A1:B2");
  });

  it("选区状态栏显示计数/求和/平均值，纯文本选区不显示求和", async () => {
    const { container } = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");

    fireEvent.click(container.querySelector('[data-cell="1:1"]')!);
    const stats = screen.getByTestId("xlsx-selection-stats");
    expect(stats).toHaveTextContent("计数 1");
    expect(stats).toHaveTextContent("求和 12");
    expect(stats).toHaveTextContent("平均值 12");

    fireEvent.click(container.querySelector('[data-cell="0:0"]')!);
    const textStats = screen.getByTestId("xlsx-selection-stats");
    expect(textStats).toHaveTextContent("计数 1");
    expect(textStats).not.toHaveTextContent("求和");

    const wrap = container.querySelector('[data-cell="0:0"]')!.closest(
      "div",
    ) as HTMLElement;
    fireEvent.keyDown(wrap, { key: "a", ctrlKey: true });
    const allStats = screen.getByTestId("xlsx-selection-stats");
    expect(allStats).toHaveTextContent("计数 4");
    expect(allStats).toHaveTextContent("求和 12");
    expect(allStats).toHaveTextContent("平均值 12");
  });

  it("同一 mtime 再次打开命中缓存，不重复下载", async () => {
    const first = render(<XlsxRenderer file={file} />);
    await screen.findByText("苹果");
    expect(downloadMock).toHaveBeenCalledTimes(1);
    first.unmount();

    downloadMock.mockClear();
    render(<XlsxRenderer file={file} />);
    expect(await screen.findByText("苹果")).toBeInTheDocument();
    expect(downloadMock).not.toHaveBeenCalled();
  });
});
