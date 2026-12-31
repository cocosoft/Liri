/**
 * OfficeEditCard — 改动卡片展开差异与点击定位（阶段 2，2026-12-25）
 */
import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import type { OfficeEditCard as OfficeEditCardData } from "../../../../types/office";
import { OfficeEditCard } from "../OfficeEditCard";

function card(overrides: Partial<OfficeEditCardData> = {}): OfficeEditCardData {
  return {
    id: "call-1",
    file: "C:\\docs\\周报.docx",
    fileName: "周报.docx",
    op: "set",
    saveMode: "overwrite",
    overwritten: true,
    changeSummary: {
      mode: "text",
      changed: true,
      summary: "文本级变更：+1 行 / -1 行",
      additions: ["新标题"],
      removals: ["旧标题"],
      note: "差异区间为近似值",
    },
    reference: "[[office:周报.docx#docx:paragraph=2]]",
    ...overrides,
  };
}

describe("OfficeEditCard", () => {
  afterEach(() => {
    cleanup();
  });

  it("默认折叠摘要；展开后显示增删行与说明；点击文件名带定位目标回调", () => {
    const onFocus = vi.fn();
    render(<OfficeEditCard card={card()} onFocus={onFocus} />);
    expect(screen.getByTestId("office-edit-card-mode")).toHaveTextContent(
      "已覆盖原文件",
    );
    expect(screen.getByText("文本级变更：+1 行 / -1 行")).toBeInTheDocument();
    expect(screen.queryByTestId("office-edit-card-diff")).toBeNull();

    const toggle = screen.getByTestId("office-edit-card-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const diff = screen.getByTestId("office-edit-card-diff");
    expect(diff).toHaveTextContent("- 旧标题");
    expect(diff).toHaveTextContent("+ 新标题");
    expect(diff).toHaveTextContent("差异区间为近似值");

    fireEvent.click(screen.getByTestId("office-edit-card-file"));
    expect(onFocus).toHaveBeenCalledWith("周报.docx", {
      kind: "docx",
      paragraphIndex: 1,
    });

    fireEvent.click(toggle);
    expect(screen.queryByTestId("office-edit-card-diff")).toBeNull();
  });

  it("草稿模式：展示待发布状态/步骤，支持撤销本步按钮", () => {
    const onUndoStep = vi.fn();
    render(
      <OfficeEditCard
        card={card({
          saveMode: "draft",
          overwritten: false,
          editSessionId: "sess-1",
          revision: 2,
        })}
        onFocus={vi.fn()}
        onUndoStep={onUndoStep}
      />,
    );
    expect(screen.getByTestId("office-edit-card-mode")).toHaveTextContent(
      "草稿修改（待发布）",
    );
    expect(screen.getByTestId("office-edit-card-revision")).toHaveTextContent(
      "第 2 步",
    );
    fireEvent.click(screen.getByTestId("office-edit-card-undo"));
    expect(onUndoStep).toHaveBeenCalledTimes(1);
  });

  it("coarse 摘要与副本模式：展开提示仅元数据摘要", () => {
    render(
      <OfficeEditCard
        card={card({
          saveMode: "copy",
          overwritten: false,
          reference: undefined,
          changeSummary: {
            mode: "coarse",
            changed: true,
            summary: "文件元数据摘要（coarse，未取得文本视图）",
          },
        })}
        onFocus={vi.fn()}
      />,
    );
    expect(screen.getByTestId("office-edit-card-mode")).toHaveTextContent(
      "另存副本",
    );
    fireEvent.click(screen.getByTestId("office-edit-card-toggle"));
    expect(screen.getByTestId("office-edit-card-coarse")).toBeInTheDocument();
    expect(screen.queryByText(/^[-+] /)).toBeNull();
  });
});
