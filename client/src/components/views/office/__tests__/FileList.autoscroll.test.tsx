// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FileList 选中自动滚动 / 键盘聚焦回归测试（jsdom 无布局，用带虚拟列表 API 的 react-window mock 驱动）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

const scrollState = vi.hoisted(() => ({
  calls: [] as Array<{ index: number; align?: string }>,
}));

vi.mock("react-window", async () => {
  const React = await import("react");
  return {
    List: ({
      rowComponent,
      rowCount,
      rowProps,
      listRef,
    }: {
      rowComponent: (props: Record<string, unknown>) => ReactNode;
      rowCount: number;
      rowProps?: Record<string, unknown>;
      listRef?: { current: unknown };
    }) => {
      const containerRef = React.useRef<HTMLDivElement>(null);
      React.useEffect(() => {
        if (!listRef) return;
        listRef.current = {
          element: containerRef.current,
          scrollToRow: (opts: { index: number; align?: string }) => {
            scrollState.calls.push(opts);
          },
        };
        return () => {
          listRef.current = null;
        };
      }, [listRef]);
      return (
        <div ref={containerRef} role="presentation">
          {Array.from({ length: rowCount }, (_, index) =>
            React.createElement(
              React.Fragment,
              { key: index },
              rowComponent({ index, style: {}, ...rowProps }),
            ),
          )}
        </div>
      );
    },
  };
});

import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { FileList } from "../FileList";

function file(name: string, mtime = 1000): FileInfo {
  return { id: name, name, size: 1024, mtime, path: `/docs/${name}` };
}

describe("FileList 选中自动滚动与键盘聚焦", () => {
  beforeEach(() => {
    scrollState.calls = [];
    Element.prototype.scrollIntoView = vi.fn();
    useOfficeStore.setState({
      fileList: [file("report.docx"), file("sheet.xlsx"), file("note.txt")],
      selectedFile: null,
      searchQuery: "",
      filterType: "all",
      previewState: "idle",
      previewError: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("点击文件选中后：按过滤后索引调用 scrollToRow({align:'smart'}) 并 scrollIntoView", () => {
    render(<FileList />);

    fireEvent.click(screen.getByText("note.txt"));

    expect(scrollState.calls).toEqual([{ index: 2, align: "smart" }]);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({
      block: "nearest",
    });
  });

  it("搜索过滤后：选中项的滚动索引按过滤结果计算", () => {
    render(<FileList />);
    fireEvent.change(screen.getByLabelText("搜索文件..."), {
      target: { value: "note" },
    });

    fireEvent.click(screen.getByText("note.txt"));

    expect(scrollState.calls).toEqual([{ index: 0, align: "smart" }]);
  });

  it("键盘导航：滚动到目标索引并把焦点移到目标行", () => {
    render(<FileList />);
    const first = document.querySelector('[data-file-id="report.docx"]')!;

    fireEvent.keyDown(first, { key: "ArrowDown" });

    expect(scrollState.calls).toEqual([{ index: 1, align: "smart" }]);
    expect(document.activeElement).toBe(
      document.querySelector('[data-file-id="sheet.xlsx"]'),
    );

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(scrollState.calls[1]).toEqual({ index: 2, align: "smart" });
    expect(document.activeElement).toBe(
      document.querySelector('[data-file-id="note.txt"]'),
    );
  });

  it("选中项不在过滤结果中：不触发滚动", () => {
    useOfficeStore.setState({ searchQuery: "note" });
    render(<FileList />);

    act(() => {
      useOfficeStore.setState({ selectedFile: file("report.docx") });
    });

    expect(scrollState.calls).toEqual([]);
  });
});
