// MIT License
// Copyright (c) 2026 190615273@qq.com

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import CodeBlock from "../CodeBlock";

describe("CodeBlock 预览模式（行号/自动换行/常显操作）", () => {
  afterEach(() => cleanup());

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
});
