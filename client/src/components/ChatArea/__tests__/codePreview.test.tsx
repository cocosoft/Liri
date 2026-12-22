// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * CodePreview（CodeMirror 6 只读编辑器）回归：
 * 渲染文档/行号/自动换行/复制反馈/搜索面板/分页提示与滚动到底回调。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LanguageDescription } from "@codemirror/language";
import CodePreview from "../CodePreview";

describe("CodePreview（CodeMirror 6 代码预览）", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("渲染文本内容并支持自动换行切换与分页提示", () => {
    const { container } = render(
      <CodePreview
        code={"const a = 1;\nconst b = 2;"}
        language="typescript"
        partial
      />,
    );
    expect(container.textContent).toContain("const a = 1;");
    expect(container.textContent).toContain("const b = 2;");
    expect(screen.getByTestId("code-preview-partial")).toHaveTextContent(
      "仅显示已加载内容",
    );

    const wrapBtn = screen.getByTestId("code-preview-wrap");
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrapBtn);
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("复制成功/失败给出反馈", async () => {
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    render(<CodePreview code={"hello"} language="text" />);
    const copyBtn = screen.getByTestId("code-preview-copy");

    fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn).toHaveTextContent("已复制"));

    fireEvent.click(copyBtn);
    await waitFor(() => expect(copyBtn).toHaveTextContent("复制失败"));
  });

  it("打开搜索面板并支持滚动到底回调", async () => {
    const onReachBottom = vi.fn();
    render(
      <CodePreview
        code={"alpha\nbeta\nalpha"}
        language="text"
        scrollTestId="preview-scroll"
        onReachBottom={onReachBottom}
      />,
    );
    fireEvent.click(screen.getByTestId("code-preview-search"));
    await waitFor(() =>
      expect(document.querySelector(".cm-search")).not.toBeNull(),
    );

    const scroller = screen.getByTestId("preview-scroll");
    Object.defineProperty(scroller, "scrollHeight", {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientHeight", {
      value: 300,
      configurable: true,
    });
    scroller.scrollTop = 700;
    fireEvent.scroll(scroller);
    expect(onReachBottom).toHaveBeenCalledTimes(1);
  });

  it("工具栏获得焦点时 Ctrl/Cmd+F 也能打开搜索面板", async () => {
    render(<CodePreview code={"alpha\nbeta"} language="text" />);
    expect(document.querySelector(".cm-search")).toBeNull();
    fireEvent.keyDown(screen.getByTestId("code-preview-wrap"), {
      key: "f",
      code: "KeyF",
      ctrlKey: true,
    });
    await waitFor(() =>
      expect(document.querySelector(".cm-search")).not.toBeNull(),
    );
  });

  it("语法包加载失败时退回纯文本并给出提示", async () => {
    vi.spyOn(LanguageDescription.prototype, "load").mockRejectedValueOnce(
      new Error("grammar unavailable"),
    );
    render(<CodePreview code={"const a = 1;"} language="typescript" />);
    await waitFor(() =>
      expect(
        screen.getByTestId("code-preview-highlight-failed"),
      ).toHaveTextContent("语法高亮加载失败"),
    );
  });
});
