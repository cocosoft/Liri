// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import CodeBlock from "../CodeBlock";
import BlockContent from "../BlockContent";

describe("CodeBlock 预览模式（行号/自动换行/常显操作）", () => {
  afterEach(() => cleanup());

  it("searchable 模式支持 Ctrl+F 聚焦、命中高亮与 Esc 清除", async () => {
    const { container } = render(
      <CodeBlock
        code={"const a = 1;\nconst b = 2;\nconst a = 3;"}
        language="typescript"
        showLineNumbers
        searchable
      />,
    );

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByTestId("code-search-input");
    await waitFor(() => expect(input).toHaveFocus());

    fireEvent.change(input, { target: { value: "const" } });
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("1 / 3");
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(3);
    expect(
      container.querySelectorAll("mark.pdf-search-mark-active"),
    ).toHaveLength(1);

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("2 / 3");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("code-search-input")).toBeNull();
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(0);
  });

  it("分页截断时搜索显示「仅搜索已加载内容」提示", async () => {
    render(
      <CodeBlock
        code={"alpha beta alpha"}
        language="text"
        showLineNumbers
        searchable
        searchPartial
      />,
    );
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByTestId("code-search-input");
    await waitFor(() => expect(input).toHaveFocus());

    expect(screen.queryByTestId("code-search-partial")).toBeNull();
    fireEvent.change(input, { target: { value: "alpha" } });
    expect(screen.getByTestId("code-search-partial")).toHaveTextContent(
      "仅搜索已加载内容",
    );
  });

  it("代码搜索支持区分大小写、全词与正则选项", async () => {
    const { container } = render(
      <CodeBlock
        code={"Foo foo food\nFOO"}
        language="text"
        showLineNumbers
        searchable
      />,
    );
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = await screen.findByTestId("code-search-input");
    await waitFor(() => expect(input).toHaveFocus());

    fireEvent.change(input, { target: { value: "foo" } });
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("1 / 4");

    fireEvent.click(screen.getByTestId("code-search-whole-word"));
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("1 / 3");

    fireEvent.click(screen.getByTestId("code-search-case"));
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("1 / 1");
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(1);

    fireEvent.click(screen.getByTestId("code-search-case"));
    fireEvent.click(screen.getByTestId("code-search-whole-word"));
    fireEvent.click(screen.getByTestId("code-search-regex"));
    fireEvent.change(input, { target: { value: "f.o" } });
    expect(screen.getByTestId("code-search-count")).toHaveTextContent("1 / 4");

    fireEvent.change(input, { target: { value: "(" } });
    expect(screen.getByTestId("code-search-count")).toHaveTextContent(
      "正则表达式无效",
    );
    expect(container.querySelectorAll("mark.pdf-search-mark")).toHaveLength(0);
  });

  it("显示行号并在开启自动换行后隐藏行号、切换 pre 换行样式", () => {
    const { container } = render(
      <CodeBlock
        code={"line1\nline2\nline3"}
        language="python"
        showLineNumbers
        wrapToggle
        alwaysShowActions
      />,
    );

    const lineNumbers = container.querySelector(
      'span[aria-hidden="true"].select-none',
    );
    expect(lineNumbers?.textContent).toBe("1\n2\n3");
    const pre = container.querySelector("pre")!;
    expect(pre.className).not.toContain("whitespace-pre-wrap");

    const wrapBtn = screen.getByRole("button", { name: "自动换行" });
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrapBtn);

    expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
    expect(pre.className).toContain("whitespace-pre-wrap");
    expect(
      container.querySelector('span[aria-hidden="true"].select-none'),
    ).toBeNull();
    // 复制按钮常显（不依赖 hover）
    const copyBtn = screen.getByRole("button", { name: "复制代码" });
    expect(copyBtn.className).not.toContain("opacity-0");
  });

  it("复制失败时按钮显示失败反馈（对齐 DSH copyFailed）", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    render(
      <CodeBlock code={"const a = 1;"} language="typescript" alwaysShowActions />,
    );

    const copyBtn = screen.getByRole("button", { name: "复制代码" });
    fireEvent.click(copyBtn);

    await waitFor(() => expect(copyBtn).toHaveTextContent("复制失败"));
    expect(copyBtn).toHaveAttribute("aria-label", "复制失败");
  });

  it("Markdown 围栏代码块提供自动换行开关", () => {
    render(
      <BlockContent
        block={{
          id: 1,
          type: "code",
          content: "const veryLong = true;",
          language: "typescript",
        }}
        renderText={() => []}
        renderHeading={() => <span />}
        renderList={() => <span />}
        renderTable={() => null}
      />,
    );

    const wrapBtn = screen.getByRole("button", { name: "自动换行" });
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrapBtn);
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true");
  });
});
