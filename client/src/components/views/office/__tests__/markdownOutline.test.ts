// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import { parseMarkdownHeadings } from "../markdownOutline";

describe("parseMarkdownHeadings（Markdown 文档大纲）", () => {
  it("提取 ATX 标题层级与连续序号，去除行内 Markdown 标记", () => {
    const headings = parseMarkdownHeadings(
      "# 一级标题\n正文\n## **二级** `标题`\n### [链接](https://a.test)\n",
    );
    expect(headings).toEqual([
      { index: 0, level: 1, text: "一级标题" },
      { index: 1, level: 2, text: "二级 标题" },
      { index: 2, level: 3, text: "链接" },
    ]);
  });

  it("忽略围栏代码块中的 # 行，闭合围栏后恢复识别", () => {
    const md = [
      "# 真标题",
      "```md",
      "# 代码块里的假标题",
      "```",
      "## 第二个标题",
      "~~~",
      "### 另一个假标题",
      "~~~",
      "#### 尾部闭合 ####",
    ].join("\n");
    expect(parseMarkdownHeadings(md).map((h) => h.text)).toEqual([
      "真标题",
      "第二个标题",
      "尾部闭合",
    ]);
  });

  it("忽略无空格的 # 行与空标题", () => {
    expect(parseMarkdownHeadings("#没有空格\n#   \n")).toEqual([]);
  });
});
