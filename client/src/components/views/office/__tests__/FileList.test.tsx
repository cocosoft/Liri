// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FileList 交互回归测试：搜索/类型过滤、空态、键盘导航、删除失败提示。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("react-window", () => ({
  // 直接调用 rowComponent 返回其 div（而非作为新组件类型渲染），
  // 避免每次状态更新因 Row 引用变化导致行 DOM 重挂载、测试中节点引用失效。
  List: ({
    rowComponent,
    rowCount,
    rowProps,
  }: {
    rowComponent: (props: Record<string, unknown>) => ReactNode;
    rowCount: number;
    rowProps?: Record<string, unknown>;
  }) => (
    <div role="presentation">
      {Array.from({ length: rowCount }, (_, index) =>
        rowComponent({ index, style: {}, ...rowProps }),
      )}
    </div>
  ),
}));

const deleteDocMock = vi.fn();
const renameDocMock = vi.fn();
vi.mock("../../../../services/officeApi", () => ({
  officeApi: {
    deleteDoc: (...args: unknown[]) => deleteDocMock(...args),
    renameDoc: (...args: unknown[]) => renameDocMock(...args),
  },
}));

import { useOfficeStore, type FileInfo } from "../../../../stores/officeStore";
import { FileList } from "../FileList";

function file(name: string, mtime = 1000): FileInfo {
  return { id: name, name, size: 1024, mtime, path: `/docs/${name}` };
}

describe("FileList 搜索/过滤/键盘导航/错误提示", () => {
  beforeEach(() => {
    deleteDocMock.mockReset();
    renameDocMock.mockReset();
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
  });

  it("搜索过滤 + 清空搜索恢复列表 + 无结果空态", () => {
    render(<FileList />);
    expect(screen.getByText("report.docx")).toBeInTheDocument();

    const search = screen.getByLabelText("搜索文件...");
    fireEvent.change(search, { target: { value: "sheet" } });
    expect(screen.queryByText("report.docx")).toBeNull();
    expect(screen.getByText("sheet.xlsx")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("清空搜索"));
    expect(screen.getByText("report.docx")).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("无匹配文件")).toBeInTheDocument();
  });

  it("类型筛选：点选 docx 只显示 docx 文件", () => {
    render(<FileList />);

    fireEvent.click(screen.getByRole("button", { name: /文档/ }));

    const state = useOfficeStore.getState();
    expect(state.filterType).toBe("docx");
    expect(screen.getByText("report.docx")).toBeInTheDocument();
    expect(screen.queryByText("note.txt")).toBeNull();
  });

  it("点击文件选中并进入 loading 预览态", () => {
    render(<FileList />);

    fireEvent.click(screen.getByText("sheet.xlsx"));

    const state = useOfficeStore.getState();
    expect(state.selectedFile?.id).toBe("sheet.xlsx");
    expect(state.previewState).toBe("loading");
  });

  it("键盘导航：ArrowDown/End/Home/Enter 切换并选中", () => {
    render(<FileList />);
    const first = document.querySelector('[data-file-id="report.docx"]')!;
    const last = document.querySelector('[data-file-id="note.txt"]')!;

    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(useOfficeStore.getState().selectedFile?.id).toBe("sheet.xlsx");

    fireEvent.keyDown(last, { key: "Home" });
    expect(useOfficeStore.getState().selectedFile?.id).toBe("report.docx");

    fireEvent.keyDown(first, { key: "End" });
    expect(useOfficeStore.getState().selectedFile?.id).toBe("note.txt");

    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(useOfficeStore.getState().selectedFile?.id).toBe("sheet.xlsx");

    act(() => {
      useOfficeStore.setState({ selectedFile: null, previewState: "idle" });
    });
    fireEvent.keyDown(last, { key: "Enter" });
    expect(useOfficeStore.getState().selectedFile?.id).toBe("note.txt");
    expect(useOfficeStore.getState().previewState).toBe("loading");
  });

  it("roving tabindex：无选中时仅首行可 Tab 聚焦，选中后跟随选中行", () => {
    const { rerender } = render(<FileList />);
    expect(
      document.querySelector('[data-file-id="report.docx"]')!.getAttribute("tabindex"),
    ).toBe("0");
    expect(
      document.querySelector('[data-file-id="sheet.xlsx"]')!.getAttribute("tabindex"),
    ).toBe("-1");

    act(() => {
      useOfficeStore.setState({ selectedFile: file("sheet.xlsx") });
    });
    rerender(<FileList />);
    expect(
      document.querySelector('[data-file-id="sheet.xlsx"]')!.getAttribute("tabindex"),
    ).toBe("0");
  });

  it("删除接口返回 ok:false 时显示失败提示且不调用刷新成功路径", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    deleteDocMock.mockResolvedValue({ ok: false, error: { message: "boom" } });
    render(<FileList />);

    const row = document.querySelector('[data-file-id="note.txt"]')!;
    fireEvent.mouseEnter(row);
    fireEvent.click(
      row.querySelector(`[aria-label="删除"]`) as HTMLButtonElement,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("删除失败");
    });
    vi.restoreAllMocks();
  });
});
