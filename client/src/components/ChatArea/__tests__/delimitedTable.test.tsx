// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import DelimitedTable from "../DelimitedTable";

describe("DelimitedTable（CSV / TSV 表格预览）", () => {
  afterEach(() => cleanup());

  it("首行作为数据、显示列标与行号", () => {
    const { container } = render(
      <DelimitedTable content={"区域,Q1\n华东,100\n华南,150"} delimiter="," />,
    );
    const headers = Array.from(container.querySelectorAll("thead th")).map(
      (node) => node.textContent,
    );
    expect(headers).toEqual(["#", "A", "B"]);
    expect(container.querySelector('[data-csv-cell="0:0"]')?.textContent).toBe(
      "区域",
    );
    expect(container.querySelector('[data-csv-cell="2:1"]')?.textContent).toBe(
      "150",
    );
    const rowNumbers = Array.from(container.querySelectorAll("tbody th")).map(
      (node) => node.textContent,
    );
    expect(rowNumbers).toEqual(["1", "2", "3"]);
  });

  it("表格内搜索：命中计数、高亮、上/下一个与 Esc 清空", () => {
    const { container } = render(
      <DelimitedTable content={"区域,Q1\n华东,100\n华南,150"} delimiter="," />,
    );
    const input = screen.getByTestId("csv-search-input");
    fireEvent.change(input, { target: { value: "华" } });

    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("1 / 2");
    expect(
      container.querySelector('[data-csv-cell="1:0"]')?.className,
    ).toContain("bg-amber-300");
    expect(
      container.querySelector('[data-csv-cell="2:0"]')?.className,
    ).toContain("bg-amber-100");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("2 / 2");
    expect(
      container.querySelector('[data-csv-cell="2:0"]')?.className,
    ).toContain("bg-amber-300");

    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("1 / 2");

    fireEvent.change(input, { target: { value: "不存在" } });
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("无结果");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("csv-search-count")).toBeNull();
  });

  it("点击单元格显示地址与内容，并支持按钮 / Ctrl+C 复制", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const { container } = render(
      <DelimitedTable content={"区域,Q1\n华东,100"} delimiter="," />,
    );
    fireEvent.click(container.querySelector('[data-csv-cell="1:0"]')!);

    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("A2");
    expect(screen.getByTestId("csv-selected-value")).toHaveTextContent("华东");
    expect(
      container.querySelector('[data-csv-cell="1:0"]')?.className,
    ).toContain("ring-blue-500");

    fireEvent.click(screen.getByLabelText("复制单元格"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("华东"));
    expect(await screen.findByText("已复制")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "c", ctrlKey: true });
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
  });

  it("选中单元格后可用方向键移动（输入框聚焦时不拦截）", () => {
    const { container } = render(
      <DelimitedTable content={"区域,Q1\n华东,100\n华南,150"} delimiter="," />,
    );
    fireEvent.click(container.querySelector('[data-csv-cell="1:0"]')!);
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("A2");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("B2");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("B3");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("A3");
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("A2");

    const input = screen.getByTestId("csv-search-input");
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(screen.getByTestId("csv-selected-address")).toHaveTextContent("A2");
  });

  it("Ctrl+F 打开并聚焦表格搜索框", async () => {
    render(<DelimitedTable content={"区域,Q1\n华东,100"} delimiter="," />);
    const input = screen.getByTestId("csv-search-input");
    expect(input).not.toHaveFocus();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    await waitFor(() => expect(input).toHaveFocus());
  });

  it("超过 500 行时截断并提示", () => {
    const content = Array.from({ length: 505 }, (_, i) => `row${i}`).join("\n");
    const { container } = render(
      <DelimitedTable content={content} delimiter="," />,
    );
    expect(container.querySelectorAll("tbody tr")).toHaveLength(500);
    expect(screen.getByText("仅显示前 500 行")).toBeInTheDocument();
  });

  it("搜索选项：区分大小写与全词匹配", () => {
    render(
      <DelimitedTable
        content={"Alpha,alpha,alphabet\nfoo,bar,baz"}
        delimiter=","
      />,
    );
    const input = screen.getByTestId("csv-search-input");
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("1 / 3");

    fireEvent.click(screen.getByTestId("csv-search-whole-word"));
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("1 / 2");

    fireEvent.click(screen.getByTestId("csv-search-case"));
    expect(screen.getByTestId("csv-search-count")).toHaveTextContent("1 / 1");
  });

  it("CSV 引号格式有误时展示错误提示而不是错位表格", () => {
    const { container } = render(
      <DelimitedTable content={'a,b\n"未闭合,1'} delimiter="," />,
    );
    expect(screen.getByTestId("csv-parse-error")).toHaveTextContent(
      "第 2 行第 1 列",
    );
    expect(container.querySelector("table")).toBeNull();
  });
});
