/**
 * DeliverableCard — 阶段 3：交付文件可点击打开 + oversized 标记。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import DeliverableCard from "../DeliverableCard";
import type { DeliverableData } from "../../../types";

const DATA: DeliverableData = {
  summary: "生成 report.docx 与 PDF",
  files: [
    { path: "C:\\out\\report.docx", change: "added", status: "pending" },
    {
      path: "C:\\out\\huge.pdf",
      change: "modified",
      status: "pending",
      oversized: true,
      note: "文件超过变更摘要上限，仅登记元数据",
    },
  ],
};

describe("DeliverableCard（阶段 3）", () => {
  afterEach(() => {
    cleanup();
  });

  it("传入 onFileOpen 时文件可点击打开；oversized 显示标记", () => {
    const onFileOpen = vi.fn();
    render(<DeliverableCard data={DATA} onFileOpen={onFileOpen} />);
    expect(screen.getByText("生成 report.docx 与 PDF")).toBeInTheDocument();
    const buttons = screen.getAllByTestId("deliverable-file-open");
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    expect(onFileOpen).toHaveBeenCalledWith("C:\\out\\report.docx");
    fireEvent.click(buttons[1]!);
    expect(onFileOpen).toHaveBeenCalledWith("C:\\out\\huge.pdf");

    const oversized = screen.getAllByTestId("deliverable-file-oversized");
    expect(oversized).toHaveLength(1);
    expect(oversized[0]).toHaveTextContent("超大文件");
    expect(oversized[0]).toHaveAttribute(
      "title",
      "文件超过变更摘要上限，仅登记元数据",
    );
  });

  it("未传 onFileOpen 时不渲染可点击按钮（兼容既有调用方）", () => {
    render(<DeliverableCard data={DATA} />);
    expect(screen.queryAllByTestId("deliverable-file-open")).toHaveLength(0);
    expect(screen.getByText("C:\\out\\report.docx")).toBeInTheDocument();
    expect(screen.getByTestId("deliverable-file-oversized")).toBeInTheDocument();
  });
});
